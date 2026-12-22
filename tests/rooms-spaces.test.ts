import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  collectOrdinaryDashboards,
  collectSpaces,
  filterDashboards,
  filterSpaces,
  formatSpacesSummary,
  isHiddenPath,
  ordinaryApps,
  selectHomeSpaces,
  type TodaySpace,
} from "../web/lib/rooms-spaces.ts";
import type { BotStatus, Layout, TreeNode } from "../web/types.ts";
import { makeVault } from "./helpers.ts";

function makeBot(over: Partial<BotStatus> & Pick<BotStatus, "id" | "name" | "path">): BotStatus {
  return {
    color: "teal",
    kind: "folder",
    archived: false,
    paused: false,
    needs_review: false,
    state: "idle",
    unread: 0,
    conversations: 0,
    model: {},
    ...over,
  };
}

function makeLayout(over: Partial<Layout> = {}): Layout {
  return {
    agents: [],
    exclude: [],
    paused: [],
    readonly: [],
    sources: [],
    hidden: [],
    rules: [],
    ...over,
  };
}

test("layout-driven grouping orders by layout.agents with no hardcoded PARA", () => {
  const bots: BotStatus[] = [
    makeBot({
      id: "b1", name: "Orbit", path: "Studios/Orbit",
      space: { root: "Studios/Orbit/Space", entry: "Studios/Orbit/Space/index.html", ok: true },
    }),
    makeBot({
      id: "b2", name: "Northwind", path: "Clients/Northwind",
      space: { root: "Clients/Northwind/Space", entry: "Clients/Northwind/Space/index.openui", ok: true },
    }),
    makeBot({
      id: "b3", name: "Solo", path: "Solo",
      space: { root: "Solo/Space", entry: "Solo/Space/index.html", ok: true },
    }),
    makeBot({
      id: "b4", name: "Lab A", path: "Labs/Lab A",
      space: { root: "Labs/Lab A/Space", entry: "Labs/Lab A/Space/index.html", ok: true },
    }),
  ];
  const inv = collectSpaces({
    bots,
    layout: makeLayout({ agents: ["Clients/*", "Studios/*"] }),
  });

  // Layout order first (Clients, Studios), then extra folders alphabetically (Labs), then root ("Vault").
  assert.deepEqual(inv.groups.map((g) => g.name), ["Clients", "Studios", "Labs", "Vault"]);
  assert.deepEqual(inv.groups.map((g) => g.count), [1, 1, 1, 1]);
  assert.equal(inv.totals.total, 4);
});

test("55 spaces keep real totals while Home shortcuts stay capped at 3-4 meaningful items", () => {
  const bots: BotStatus[] = [];
  for (let i = 1; i <= 55; i++) {
    const group = i <= 25 ? "Engagements" : i <= 45 ? "Operations" : "Workshops";
    const path = `${group}/Space ${String(i).padStart(2, "0")}`;
    bots.push(makeBot({
      id: `bot-${i}`,
      name: `Space ${String(i).padStart(2, "0")}`,
      path,
      state: i === 12 ? "working" : i === 50 ? "paused" : "idle",
      paused: i === 50,
      space: {
        root: `${path}/Space`,
        entry: `${path}/Space/index.html`,
        ok: i !== 30,
        problems: i === 30 ? 2 : 0,
        stale: i === 18 ? 4 : i === 19 ? 1 : 0,
        status: `Status line ${i}`,
        built_at: `2026-12-${String(1 + (i % 10)).padStart(2, "0")}T10:00:00.000Z`,
      },
    }));
  }
  // Add an archived space: must not inflate active total or Home shortcuts.
  bots.push(makeBot({
    id: "bot-arch",
    name: "Retired",
    path: "Old/Retired",
    archived: true,
    space: { root: "Old/Retired/Space", entry: "Old/Retired/Space/index.html", ok: true },
  }));

  const inv = collectSpaces({
    bots,
    layout: makeLayout({ agents: ["Engagements/*", "Operations/*", "Workshops/*"] }),
    recent: ["Workshops/Space 48/Space/index.html"],
  });

  assert.equal(inv.totals.total, 55);
  assert.equal(inv.totals.archived, 1);
  assert.equal(inv.totals.problems, 1);
  assert.equal(inv.totals.stale, 2);
  assert.equal(inv.totals.working, 1);
  assert.equal(formatSpacesSummary(inv.totals), "1 needs attention · 1 working · 2 to update");

  const home4 = selectHomeSpaces(inv, 4);
  assert.equal(home4.length, 4);
  // Broken space first, working second, recently opened third, most stale fourth.
  assert.deepEqual(home4.map((s) => s.botId), ["bot-30", "bot-12", "bot-48", "bot-18"]);
  assert.equal(selectHomeSpaces(inv, 3).length, 3);
  // Never exceeds 4 even if caller asks for more.
  assert.equal(selectHomeSpaces(inv, 20).length, 4);
});

test("generated entry paths, ordinary non-space apps, hidden paths, and permissions are respected", () => {
  const bots: BotStatus[] = [
    makeBot({
      id: "openui",
      name: "Live Board",
      path: "Teams/Core",
      space: { root: "Teams/Core/Space 2", entry: "Teams/Core/Space 2/views/main.openui", ok: true },
    }),
    makeBot({
      id: "hidden-bot",
      name: "Private Space",
      path: "Private/Secret",
      space: { root: "Private/Secret/Space", entry: "Private/Secret/Space/index.html", ok: true },
    }),
    makeBot({
      id: "arch",
      name: "Old Space",
      path: "Cold/Old",
      archived: true,
      space: { root: "Cold/Old/Space", entry: "Cold/Old/Space/board.html", ok: true },
    }),
  ];

  // Unreadable bot in todaySpaces (absent from `bots`) must NOT leak into inventory.
  const todaySpaces: TodaySpace[] = [
    { bot_id: "openui", entry: "Teams/Core/Space 2/views/live.openui", status: "Fresh build", ok: true, problems: 0, stale: 0 },
    { bot_id: "unreadable-bot", bot: "Ghost", entry: "Ghost/Space/index.html", ok: true, problems: 0, stale: 0 },
  ];

  const fronts: Record<string, string> = {
    "Teams/Core/Space 2": "Teams/Core/Space 2/views/live.openui",
    "Cold/Old/Space": "Cold/Old/Space/board.html",
    "Dashboards/KPI": "Dashboards/KPI/metrics.html",
    "Teams/Core/Calculator": "Teams/Core/Calculator/index.openui",
    "Private/HiddenApp": "Private/HiddenApp/index.html",
  };
  const apps = Object.keys(fronts);
  const layout = makeLayout({ agents: ["Teams/*"], hidden: ["Private", "Secret/**"] });

  assert.equal(isHiddenPath("Private/Secret/Space/index.html", layout.hidden), true);
  assert.equal(isHiddenPath("Teams/Core/Space 2/views/live.openui", layout.hidden), false);

  const inv = collectSpaces({ bots, todaySpaces, fronts, layout });
  assert.deepEqual(inv.active.map((s) => s.botId), ["openui"]);
  assert.equal(inv.active[0]?.entry, "Teams/Core/Space 2/views/live.openui");
  assert.equal(inv.active[0]?.status, "Fresh build");
  assert.deepEqual(inv.archived.map((s) => s.botId), ["arch"]);

  // Ordinary apps exclude active spaces, archived spaces, and hidden apps, keeping standalone apps intact.
  const ordinary = ordinaryApps(apps, bots, { todaySpaces, fronts, layout });
  assert.deepEqual(ordinary, ["Dashboards/KPI", "Teams/Core/Calculator"]);
});

test("duplicate space titles receive minimal disambiguating locations and search ranks cleanly", () => {
  const bots: BotStatus[] = [
    makeBot({
      id: "n", name: "Roadmap", path: "Clients/Northwind/Roadmap",
      space: { root: "Clients/Northwind/Roadmap/Space", entry: "Clients/Northwind/Roadmap/Space/index.html", ok: true, status: "Release Friday" },
    }),
    makeBot({
      id: "c", name: "Roadmap", path: "Clients/Contoso/Roadmap",
      space: { root: "Clients/Contoso/Roadmap/Space", entry: "Clients/Contoso/Roadmap/Space/index.html", ok: true, stale: 2, status: "Draft Q2" },
    }),
    makeBot({
      id: "ni", name: "Roadmap", path: "Clients/Northwind/Internal/Roadmap",
      space: { root: "Clients/Northwind/Internal/Roadmap/Space", entry: "Clients/Northwind/Internal/Roadmap/Space/index.html", ok: true },
    }),
    makeBot({
      id: "ci", name: "Roadmap", path: "Clients/Contoso/Internal/Roadmap",
      space: { root: "Clients/Contoso/Internal/Roadmap/Space", entry: "Clients/Contoso/Internal/Roadmap/Space/index.html", ok: true },
    }),
    makeBot({
      id: "cafe", name: "Café Operations", path: "Venues/Café Operations",
      space: { root: "Venues/Café Operations/Space", entry: "Venues/Café Operations/Space/index.html", ok: false, problems: 1, status: "Missing schedule" },
    }),
  ];

  const inv = collectSpaces({ bots, layout: makeLayout({ agents: ["Clients/*", "Venues/*"] }) });
  const byId = new Map(inv.active.map((s) => [s.botId, s]));
  assert.equal(byId.get("n")?.disambiguator, "Clients/Northwind");
  assert.equal(byId.get("c")?.disambiguator, "Clients/Contoso");
  assert.equal(byId.get("ni")?.disambiguator, "Northwind/Internal");
  assert.equal(byId.get("ci")?.disambiguator, "Contoso/Internal");
  assert.equal(byId.get("cafe")?.disambiguator, "");

  // Accent-insensitive search
  const cafeSearch = filterSpaces(inv, { query: "cafe" });
  assert.deepEqual(cafeSearch.active.map((s) => s.botId), ["cafe"]);

  // Multi-word search across location + status
  const nwSearch = filterSpaces(inv, { query: "northwind release" });
  assert.deepEqual(nwSearch.active.map((s) => s.botId), ["n"]);

  // State filters
  assert.deepEqual(filterSpaces(inv, { filter: "attention" }).active.map((s) => s.botId), ["cafe"]);
  assert.deepEqual(filterSpaces(inv, { filter: "stale" }).active.map((s) => s.botId), ["c"]);

  // Group filter
  const venues = filterSpaces(inv, { group: "Venues" });
  assert.deepEqual(venues.active.map((s) => s.botId), ["cafe"]);
});

test("ordinary dashboards are collected cleanly, searchable, disambiguated, and never counted as Spaces", () => {
  const bots: BotStatus[] = [
    makeBot({
      id: "vault", name: "Vault", kind: "vault", path: "",
      space: { root: "Invalid/Space", entry: "Invalid/Space/index.html", ok: true },
    }),
    makeBot({
      id: "active-1", name: "Core", path: "Teams/Core",
      space: { root: "Teams/Core/Space", entry: "Teams/Core/Space/index.html", ok: true },
    }),
    makeBot({
      id: "arch-no-space", name: "Retired", path: "Cold/Retired", archived: true,
    }),
    makeBot({
      id: "hidden-page", name: "Secret Note", kind: "page", path: "Secret/Note.md",
      space: { root: "Secret/Note/Space", entry: "Secret/Note/Space/index.html", ok: true },
    }),
  ];

  const todaySpaces: TodaySpace[] = [
    // Unreadable agent with a nested Space entry: must not leak into Spaces OR Dashboards.
    { bot_id: "ghost-bot", bot: "Ghost", entry: "Ghost/Space/views/main.openui", ok: true },
  ];

  const fronts: Record<string, string> = {
    "Teams/Core/Space": "Teams/Core/Space/index.html",
    "Teams/Core/Estimator": "Teams/Core/Estimator/index.html",
    "Dashboards/Weekly Pulse": "Dashboards/Weekly Pulse/pulse.html",
    "Clients/Northwind/Tracker": "Clients/Northwind/Tracker/index.html",
    "Clients/Contoso/Tracker": "Clients/Contoso/Tracker/views/board.openui",
    "Reports/Café Metrics": "Reports/Café Metrics/metrics.html",
    // Negative / unsafe / unavailable / orphan / unreadable cases:
    "Ghost/Space": "Ghost/Space/views/main.openui",
    "Secret/HiddenBoard": "Secret/HiddenBoard/index.html",
    "Secret/Note/Space": "Secret/Note/Space/index.html",
    "Dashboards/HiddenEntry": "Dashboards/HiddenEntry/secret.html",
    "Dashboards/NotAnApp": "Dashboards/NotAnApp/README.md",
    "Dashboards/OutsideFront": "Other/index.html",
    "Cold/Retired/OldDash": "Cold/Retired/OldDash/index.html",
    "VaultArchive/Orphan/Space": "VaultArchive/Orphan/Space/index.html",
    "Restricted/Team/Space": "Restricted/Team/Space/index.html",
    "Restricted/Note/Space": "Restricted/Note/Space/index.html",
    "Orphan/Removed/Space": "Orphan/Removed/Space/index.html",
    "Dashboards/DeletedOnDisk": "Dashboards/DeletedOnDisk/index.html",
  };

  const apps = [...Object.keys(fronts), "Dashboards/MissingFront", "../Escape/App", "Dashboards/.dot"];

  const owners: Record<string, string> = {
    "Teams/Core": "active-1",
    "Cold/Retired": "arch-no-space",
    "Restricted/Team": "unreadable-folder-bot",
    "Restricted/Note.md": "unreadable-page-bot",
  };

  const layout = makeLayout({
    agents: ["Teams/*"],
    paused: ["VaultArchive/**"],
    archive: "VaultArchive",
    hidden: ["Secret/**", "**/secret.html"],
  });

  const makeFile = (path: string): TreeNode => ({ name: path.split("/").pop()!, path, type: "file", kind: "app" });
  const tree: TreeNode = {
    name: "",
    path: "",
    type: "dir",
    children: [
      {
        name: "Teams", path: "Teams", type: "dir", children: [
          {
            name: "Core", path: "Teams/Core", type: "dir", children: [
              { name: "Space", path: "Teams/Core/Space", type: "dir", children: [makeFile("Teams/Core/Space/index.html")] },
              { name: "Estimator", path: "Teams/Core/Estimator", type: "dir", children: [makeFile("Teams/Core/Estimator/index.html")] },
            ],
          },
        ],
      },
      {
        name: "Dashboards", path: "Dashboards", type: "dir", children: [
          { name: "Weekly Pulse", path: "Dashboards/Weekly Pulse", type: "dir", children: [makeFile("Dashboards/Weekly Pulse/pulse.html")] },
          { name: "HiddenEntry", path: "Dashboards/HiddenEntry", type: "dir", children: [makeFile("Dashboards/HiddenEntry/secret.html")] },
          // DeletedOnDisk intentionally absent from tree!
        ],
      },
      {
        name: "Clients", path: "Clients", type: "dir", children: [
          {
            name: "Northwind", path: "Clients/Northwind", type: "dir", children: [
              { name: "Tracker", path: "Clients/Northwind/Tracker", type: "dir", children: [makeFile("Clients/Northwind/Tracker/index.html")] },
            ],
          },
          {
            name: "Contoso", path: "Clients/Contoso", type: "dir", children: [
              {
                name: "Tracker", path: "Clients/Contoso/Tracker", type: "dir", children: [
                  { name: "views", path: "Clients/Contoso/Tracker/views", type: "dir", children: [makeFile("Clients/Contoso/Tracker/views/board.openui")] },
                ],
              },
            ],
          },
        ],
      },
      {
        name: "Reports", path: "Reports", type: "dir", children: [
          { name: "Café Metrics", path: "Reports/Café Metrics", type: "dir", children: [makeFile("Reports/Café Metrics/metrics.html")] },
        ],
      },
      {
        name: "Restricted", path: "Restricted", type: "dir", children: [
          { name: "Team", path: "Restricted/Team", type: "dir", children: [{ name: "Space", path: "Restricted/Team/Space", type: "dir", children: [makeFile("Restricted/Team/Space/index.html")] }] },
          { name: "Note", path: "Restricted/Note", type: "dir", children: [{ name: "Space", path: "Restricted/Note/Space", type: "dir", children: [makeFile("Restricted/Note/Space/index.html")] }] },
        ],
      },
      {
        name: "Orphan", path: "Orphan", type: "dir", children: [
          { name: "Removed", path: "Orphan/Removed", type: "dir", children: [{ name: "Space", path: "Orphan/Removed/Space", type: "dir", children: [makeFile("Orphan/Removed/Space/index.html")] }] },
        ],
      },
    ],
  };

  // Spaces inventory counts ONLY active readable agent Spaces (never vault bot, never dashboards).
  const inv = collectSpaces({ bots, todaySpaces, fronts, layout });
  assert.equal(inv.totals.total, 1);
  assert.deepEqual(inv.active.map((s) => s.botId), ["active-1"]);

  const dashboards = collectOrdinaryDashboards({
    apps,
    bots,
    todaySpaces,
    fronts,
    layout,
    owners,
    tree,
    spaceApps: ["Orphan/Removed/Space"],
    recent: ["Dashboards/Weekly Pulse/pulse.html"],
  });

  // Only the 5 safe, available standalone dashboards survive; recently opened first, then alphabetical.
  assert.deepEqual(
    dashboards.map((d) => d.root),
    [
      "Dashboards/Weekly Pulse",
      "Reports/Café Metrics",
      "Teams/Core/Estimator",
      "Clients/Contoso/Tracker",
      "Clients/Northwind/Tracker",
    ],
  );
  assert.equal(dashboards[0]?.title, "Weekly Pulse");
  assert.equal(dashboards[0]?.entry, "Dashboards/Weekly Pulse/pulse.html");
  assert.equal(dashboards[0]?.entryRel, "pulse.html");
  assert.equal(dashboards[2]?.locationLabel, "Teams / Core");
  assert.equal(dashboards[3]?.disambiguator, "Contoso");
  assert.equal(dashboards[4]?.disambiguator, "Northwind");

  // Search by accent-folded title, custom entry filename, path, and "dashboard" keyword.
  assert.deepEqual(filterDashboards(dashboards, "cafe").map((d) => d.root), ["Reports/Café Metrics"]);
  assert.deepEqual(filterDashboards(dashboards, "board.openui").map((d) => d.root), ["Clients/Contoso/Tracker"]);
  assert.deepEqual(filterDashboards(dashboards, "northwind tracker").map((d) => d.root), ["Clients/Northwind/Tracker"]);
  assert.equal(filterDashboards(dashboards, "dashboards").length, 5);
  assert.deepEqual(filterDashboards(dashboards, "zzzz-missing"), []);
});

test("#22 real VaultApp with 30 spaces, 5 standalone dashboards, hidden, archived orphan, and unavailable apps yields truthful inventory", async () => {
  const spaceHtml = (name: string, note: string, status: string) =>
    `<!doctype html><html><head><meta name="peers-status" content="${status}"><link rel="stylesheet" href="_peers/kit.css"><script src="_peers/peers.js"></script><script src="_peers/kit.js"></script></head>` +
    `<body><article data-card="summary" data-from="${note}"><h1>${name}</h1></article></body></html>`;

  const files: Record<string, string> = {};
  const layout = makeLayout({
    agents: ["Work/*", "Studios/*", "Research/*", "VaultArchive/*"],
    exclude: ["VaultArchive/Orphan"],
    paused: ["VaultArchive/**"],
    archive: "VaultArchive",
    hidden: ["Secret/**", "**/secret.html", "HiddenFront/README.org", "README.md"],
  });

  // 30 active spaces across custom non-PARA groups
  for (let i = 1; i <= 30; i++) {
    const group = i <= 12 ? "Work" : i <= 21 ? "Studios" : "Research";
    const folder = `${group}/Item ${String(i).padStart(2, "0")}`;
    const note = `${folder}/Overview.md`;
    files[note] = `# Item ${i}\n\nNotes for item ${i}.\n`;
    const isCustom = i === 1;
    const isBroken = i === 2;
    const entryFile = isCustom ? "board.html" : "index.html";
    files[`${folder}/Space/peers.app.json`] = JSON.stringify({
      name: `Item ${i}`,
      entry: entryFile,
      space: true,
      reads: [`${folder}/**`],
    });
    if (!isBroken) {
      files[`${folder}/Space/${entryFile}`] = spaceHtml(`Item ${i}`, note, `Ready ${i}`);
    }
  }

  // Hidden space & hidden standalone app (must never surface)
  files["Secret/HiddenProj/Overview.md"] = "# Secret\n";
  files["Secret/HiddenProj/Space/peers.app.json"] = JSON.stringify({ name: "Secret", space: true, entry: "index.html" });
  files["Secret/HiddenProj/Space/index.html"] = spaceHtml("Secret", "Secret/HiddenProj/Overview.md", "Hidden");
  files["Secret/HiddenDash/peers.app.json"] = JSON.stringify({ name: "HiddenDash", entry: "index.html" });
  files["Secret/HiddenDash/index.html"] = "<!doctype html><html><body>Hidden</body></html>";

  // Archived space & archived orphan Space folder (must never appear as active Spaces or Dashboards)
  files["VaultArchive/Retired/Overview.md"] = "# Retired\n";
  files["VaultArchive/Retired/Space/peers.app.json"] = JSON.stringify({ name: "Retired", space: true, entry: "index.html" });
  files["VaultArchive/Retired/Space/index.html"] = spaceHtml("Retired", "VaultArchive/Retired/Overview.md", "Archived");
  files["VaultArchive/Orphan/Space/peers.app.json"] = JSON.stringify({ name: "Orphan", space: true, entry: "index.html" });
  files["VaultArchive/Orphan/Space/index.html"] = spaceHtml("Orphan", "VaultArchive/Retired/Overview.md", "Orphan");

  // Unavailable app (manifest points to missing entry file)
  files["Dashboards/Unavailable/peers.app.json"] = JSON.stringify({ name: "Unavailable", entry: "missing.html" });

  // #22. A visible folder can have a hidden custom entry. It must not
  // reappear through the app inventory, a folder front or the root front.
  files["Dashboards/Masked/peers.app.json"] = JSON.stringify({ name: "Private", space: true, entry: "secret.html" });
  files["Dashboards/Masked/secret.html"] = "<!doctype html><title>Masked</title>";
  files["Dashboards/Other/peers.app.json"] = JSON.stringify({ name: "Nested", entry: "deep/secret.html" });
  files["Dashboards/Other/deep/secret.html"] = "<!doctype html><title>Nested</title>";
  files["HiddenFront/README.org"] = "* Local only";
  files["README.md"] = "# Private";

  // Five standalone ordinary non-space dashboards (must stay in ordinaryApps & Dashboards, never counted as Spaces)
  files["Dashboards/Pulse/peers.app.json"] = JSON.stringify({ name: "Pulse", entry: "pulse.html" });
  files["Dashboards/Pulse/pulse.html"] = "<!doctype html><html><body>Pulse</body></html>";
  files["Work/Item 03/Calculator/peers.app.json"] = JSON.stringify({ name: "Calculator", entry: "index.html" });
  files["Work/Item 03/Calculator/index.html"] = "<!doctype html><html><body>Calc</body></html>";
  files["Reports/Metrics/peers.app.json"] = JSON.stringify({ name: "Metrics", entry: "views/metrics.openui" });
  files["Reports/Metrics/views/metrics.openui"] = 'root = Space({ title: "Metrics", status: "OK", children: [] })\n';
  files["Tools/Budget/peers.app.json"] = JSON.stringify({ name: "Budget", entry: "index.html" });
  files["Tools/Budget/index.html"] = "<!doctype html><html><body>Budget</body></html>";
  files["Tools/Calendar/peers.app.json"] = JSON.stringify({ name: "Calendar", entry: "index.html" });
  files["Detached/Board/peers.app.json"] = JSON.stringify({ name: "Detached", space: true });
  files["Detached/Board/index.html"] = "<!doctype html><title>Detached</title>";
  files["Tools/Calendar/index.html"] = "<!doctype html><html><body>Calendar</body></html>";

  files[".peers/layout.json"] = JSON.stringify(layout, null, 2);

  const fx = await makeVault({ files });
  try {
    const { app } = fx;
    const today = app.today(app.primaryOwnerId, { rooms: true }) as { bots: BotStatus[]; spaces: TodaySpace[] };
    const tv = app.treeView() as {
      tree: TreeNode;
      owners: Record<string, string>;
      apps: string[];
      space_apps: string[];
      fronts: Record<string, string>;
    };

    const inv = collectSpaces({
      bots: today.bots,
      todaySpaces: today.spaces,
      fronts: tv.fronts,
      layout: app.layout,
    });

    assert.equal(inv.totals.total, 30);
    assert.equal(inv.totals.problems, 1);
    assert.equal(inv.totals.archived, 1);
    assert.deepEqual(inv.groups.map((g) => [g.name, g.count]), [["Work", 12], ["Studios", 9], ["Research", 9]]);
    assert.ok(!inv.active.some((s) => s.root.startsWith("Secret/")));

    const custom = inv.active.find((s) => s.bot.path === "Work/Item 01");
    assert.equal(custom?.entry, "Work/Item 01/Space/board.html");

    const broken = inv.active.find((s) => s.bot.path === "Work/Item 02");
    assert.equal(broken?.ok, false);
    assert.equal(broken?.health, "problem");

    const home = selectHomeSpaces(inv, 4);
    assert.equal(home.length, 4);
    assert.equal(home[0]?.bot.path, "Work/Item 02");

    for (const dir of ["Dashboards/Masked", "Dashboards/Other", "HiddenFront"]) {
      assert.ok(!tv.apps.includes(dir) && !tv.space_apps.includes(dir) && !(dir in tv.fronts));
    }
    assert.ok(!("root_front" in tv));
    assert.ok(tv.space_apps.includes("Detached/Board"));
    assert.ok(tv.space_apps.every((path) => tv.apps.includes(path) && !path.startsWith("Secret/")));
    const ordinary = ordinaryApps(tv.apps, today.bots, {
      todaySpaces: today.spaces,
      fronts: tv.fronts,
      layout: app.layout,
      owners: tv.owners,
      tree: tv.tree,
      spaceApps: tv.space_apps,
    });
    assert.deepEqual(
      ordinary.sort(),
      ["Dashboards/Pulse", "Reports/Metrics", "Tools/Budget", "Tools/Calendar", "Work/Item 03/Calculator"],
    );

    const dashboards = collectOrdinaryDashboards({
      apps: tv.apps,
      bots: today.bots,
      todaySpaces: today.spaces,
      fronts: tv.fronts,
      layout: app.layout,
      owners: tv.owners,
      tree: tv.tree,
      spaceApps: tv.space_apps,
    });
    assert.equal(dashboards.length, 5);
    assert.equal(dashboards.find((d) => d.root === "Reports/Metrics")?.entry, "Reports/Metrics/views/metrics.openui");
    assert.equal(dashboards.find((d) => d.root === "Dashboards/Pulse")?.entry, "Dashboards/Pulse/pulse.html");
  } finally {
    await fx.close();
  }
});

test("Rooms Spaces modules obey #3 no-HTML-parsing, #ADR0005 no-PARA, and CSS opt-in scoping", () => {
  const root = join(import.meta.dirname, "..");
  const libSrc = readFileSync(join(root, "web", "lib", "rooms-spaces.ts"), "utf8");
  const uiSrc = readFileSync(join(root, "web", "ui", "rooms-spaces.ts"), "utf8");
  const cssSrc = readFileSync(join(root, "web", "styles", "rooms-spaces.css"), "utf8");

  for (const [name, src] of [["lib", libSrc], ["ui", uiSrc]] as const) {
    assert.doesNotMatch(src, /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|\bDOMParser\b|createContextualFragment|setAttribute\(\s*["']style["']/,
      `${name} must build DOM with h() only (#3)`);
    assert.doesNotMatch(src, /localStorage|sessionStorage|indexedDB/, `${name} must not persist vault data`);
    // Strip comments before checking for hardcoded PARA folder names.
    const code = src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    assert.doesNotMatch(code, /["'](Projects|Areas|Resources|Archive)["']/, `${name} must not hardcode PARA folder names (ADR 0005)`);
  }

  // Every CSS selector rule (outside @-rule preludes) must be scoped under :root[data-rooms].
  const stripped = cssSrc
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/@[^{;]+\{/g, "{");
  for (const match of stripped.matchAll(/(?:^|[{}])([^{}]+)\{/g)) {
    const sel = match[1]!.trim();
    if (!sel) continue;
    for (const part of sel.split(",")) {
      const s = part.trim();
      if (!s) continue;
      assert.match(s, /^:root\[data-rooms/, `selector must stay opt-in under :root[data-rooms]: ${s}`);
    }
  }
});
