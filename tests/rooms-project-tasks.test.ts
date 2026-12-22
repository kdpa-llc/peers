/**
 * Rooms project/Space scoped Tasks navigation tests:
 * - opaque-only `#/tasks?bot=<id>` hash parsing & serialization (rejects content paths)
 * - menu eligibility (non-vault, non-archived folder/page agents only; no unreliable counts)
 * - exact owning folder/page agent filter semantics (including branch prefixes)
 * - zero-count & unavailable scoped agents stay scoped (never silently widen)
 * - safety guardrails: h() only (#3), no persistent storage, ADR 0005, 44px targets, TID preserved
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_TASK_FILTERS,
  filterTasks,
  matchesTaskAgent,
  parseTasksRouteHash,
  scopedTasksMenuLabel,
  scopedTasksOwner,
  taskAgentFilterOptions,
  taskRef,
  tasksRouteHash,
} from "../web/lib/tasks.ts";
import type { TaskView } from "../web/types.ts";

function makeTask(overrides: Partial<TaskView>): TaskView {
  return {
    path: "Work/Alpha/Plan.md",
    line: 4,
    title: "Draft rollout checklist",
    done: false,
    bot_id: "bot-alpha",
    bot: "Alpha",
    ...overrides,
  };
}

test("parseTasksRouteHash and tasksRouteHash handle opaque bot IDs and reject content paths", () => {
  assert.deepEqual(parseTasksRouteHash("#/tasks"), { view: "tasks" });
  assert.deepEqual(parseTasksRouteHash("tasks"), { view: "tasks" });
  assert.deepEqual(parseTasksRouteHash("#/tasks?bot=website-relaunch"), { view: "tasks", bot: "website-relaunch" });
  assert.deepEqual(parseTasksRouteHash("tasks?other=1&bot=bot_alpha.2"), { view: "tasks", bot: "bot_alpha.2" });
  assert.deepEqual(parseTasksRouteHash("#/tasks?bot="), { view: "tasks" });
  assert.deepEqual(parseTasksRouteHash("#/tasks?foo=bar"), { view: "tasks" });

  // Content paths, traversal segments, spaces, and malformed IDs never enter route scope.
  for (const bad of [
    "#/tasks?bot=Projects/Website%20Relaunch/Launch%20plan.md",
    "#/tasks?bot=Work/Alpha",
    "#/tasks?bot=../etc",
    "#/tasks?bot=.hidden",
    "#/tasks?bot=has%20space",
    "#/tasks?bot=a%3Cb",
  ]) {
    assert.deepEqual(parseTasksRouteHash(bad), { view: "tasks" }, `drops non-opaque bot value in ${bad}`);
  }

  for (const other of ["#/today", "#/p/tasks", "#/tasks/extra", "#/tasks2", "#/bot/alpha"]) {
    assert.equal(parseTasksRouteHash(other), null, `ignores non-tasks hash ${other}`);
  }

  assert.equal(tasksRouteHash(), "#/tasks");
  assert.equal(tasksRouteHash(""), "#/tasks");
  assert.equal(tasksRouteHash("website-relaunch"), "#/tasks?bot=website-relaunch");
  assert.equal(tasksRouteHash("Projects/Website Relaunch"), "#/tasks");
  assert.equal(tasksRouteHash("../escape"), "#/tasks");
});

test("scopedTasksOwner allows only known non-vault active folder/page agents and labels without numbers", () => {
  const folder = { id: "bot-alpha", name: "Alpha", kind: "folder" as const, archived: false };
  const page = { id: "bot-notes", name: "Garden beds", kind: "page" as const, archived: false };
  const paused = { id: "bot-paused", name: "Paused work", kind: "folder" as const, archived: false };
  const vault = { id: "vault", name: "Vault", kind: "vault" as const, archived: false };
  const archived = { id: "bot-old", name: "Old Talk", kind: "folder" as const, archived: true };
  const badId = { id: "Work/Bad", name: "Bad", kind: "folder" as const, archived: false };
  const blankName = { id: "bot-blank", name: "   ", kind: "folder" as const, archived: false };

  assert.equal(scopedTasksOwner(folder), folder);
  assert.equal(scopedTasksOwner(page), page);
  assert.equal(scopedTasksOwner(paused), paused);
  assert.equal(scopedTasksOwner(vault), null);
  assert.equal(scopedTasksOwner(archived), null);
  assert.equal(scopedTasksOwner(badId), null);
  assert.equal(scopedTasksOwner(blankName), null);
  assert.equal(scopedTasksOwner(null), null);
  assert.equal(scopedTasksOwner(undefined), null);

  assert.equal(scopedTasksMenuLabel("Website Relaunch"), "Tasks for Website Relaunch");
  assert.equal(scopedTasksMenuLabel("  Garden beds  "), "Tasks for Garden beds");
  assert.doesNotMatch(scopedTasksMenuLabel("Alpha"), /\d/, "menu label contains no unreliable counts");
});

test("matchesTaskAgent reuses exact folder/page agent and branch-prefix semantics without widening", () => {
  const alphaBot = { id: "bot-alpha", name: "Alpha", kind: "folder" as const, path: "Work/Alpha" };
  const alphaSubBot = { id: "bot-sub", name: "Alpha Sub", kind: "folder" as const, path: "Work/Alpha/Sub" };
  const pageBot = { id: "bot-garden", name: "Garden beds", kind: "page" as const, path: "Work/Garden beds.org" };
  const vaultBot = { id: "vault", name: "Vault", kind: "vault" as const, path: "" };

  const direct = makeTask({ path: "Work/Alpha/Plan.md", bot_id: "bot-alpha", bot: "Alpha" });
  const nested = makeTask({ path: "Work/Alpha/Sub/Tasks.org", bot_id: "bot-sub", bot: "Alpha Sub" });
  const sibling = makeTask({ path: "Work/Alpha 2/Plan.md", bot_id: "bot-alpha-2", bot: "Alpha 2" });
  const pageTask = makeTask({ path: "Work/Garden beds.org", bot_id: "bot-garden", bot: "Garden beds" });
  const companionTask = makeTask({ path: "Work/Garden beds/Soil.md", bot_id: "bot-other", bot: "Other" });
  const pageSibling = makeTask({ path: "Work/Garden beds 2.org", bot_id: "bot-garden-2", bot: "Garden beds 2" });
  const vaultTask = makeTask({ path: "Welcome.md", bot_id: "vault", bot: "Vault" });

  assert.equal(matchesTaskAgent(direct, "bot-alpha", alphaBot), true);
  assert.equal(matchesTaskAgent(nested, "bot-alpha", alphaBot), true, "folder agent includes nested branch tasks");
  assert.equal(matchesTaskAgent(sibling, "bot-alpha", alphaBot), false, "prefix check requires trailing slash");
  assert.equal(matchesTaskAgent(direct, "bot-sub", alphaSubBot), false, "child agent does not include parent tasks");
  assert.equal(matchesTaskAgent(nested, "bot-sub", alphaSubBot), true);

  assert.equal(matchesTaskAgent(pageTask, "bot-garden", pageBot), true);
  assert.equal(matchesTaskAgent(companionTask, "bot-garden", pageBot), true, "page agent includes companion folder");
  assert.equal(matchesTaskAgent(pageSibling, "bot-garden", pageBot), false);

  assert.equal(matchesTaskAgent(vaultTask, "vault", vaultBot), true);
  assert.equal(matchesTaskAgent(direct, "vault", vaultBot), false, "vault filter does not match non-vault tasks");

  // Unknown bot ID never matches unrelated tasks.
  assert.equal(matchesTaskAgent(direct, "bot-missing", undefined), false);
  assert.equal(matchesTaskAgent(vaultTask, "bot-missing", undefined), false);
  assert.equal(matchesTaskAgent(direct, "", undefined), true);
});

test("taskAgentFilterOptions preserves zero-count and unavailable scoped agents alongside TID filtering", () => {
  const bots = [
    { id: "bot-alpha", name: "Alpha", kind: "folder" as const, path: "Work/Alpha" },
    { id: "bot-zero", name: "Kitchen", kind: "folder" as const, path: "Work/Kitchen" },
    { id: "bot-beta", name: "Beta", kind: "folder" as const, path: "Work/Beta" },
  ];
  const tasks: TaskView[] = [
    makeTask({
      path: "Work/Alpha/Runbook.org",
      line: 2,
      title: "Verify failover",
      todo: "NEXT",
      level: 1,
      bot_id: "bot-alpha",
      bot: "Alpha",
      properties: { TID: "T042" },
    }),
    makeTask({
      path: "Work/Beta/Plan.md",
      line: 5,
      title: "Ship release",
      bot_id: "bot-beta",
      bot: "Beta",
    }),
  ];

  // Zero-count known agent stays in options with count 0 and returns 0 filtered tasks.
  const withZero = taskAgentFilterOptions(tasks, bots, "bot-zero");
  const zeroOpt = withZero.find((o) => o.id === "bot-zero");
  assert.deepEqual(zeroOpt, { id: "bot-zero", name: "Kitchen", count: 0, known: true });

  const byBot = (t: TaskView, id: string) => matchesTaskAgent(t, id, bots.find((b) => b.id === id));
  const zeroFiltered = filterTasks(tasks, { ...DEFAULT_TASK_FILTERS, botId: "bot-zero" }, "2026-12-11", byBot);
  assert.deepEqual(zeroFiltered, [], "zero-count scoped agent never widens to unrelated tasks");

  // Unavailable/removed bot ID stays scoped with safe fallback name and 0 tasks.
  const withUnknown = taskAgentFilterOptions(tasks, bots, "removed-bot-99");
  assert.deepEqual(
    withUnknown.find((o) => o.id === "removed-bot-99"),
    { id: "removed-bot-99", name: "Unavailable agent", count: 0, known: false },
  );
  assert.deepEqual(
    filterTasks(tasks, { ...DEFAULT_TASK_FILTERS, botId: "removed-bot-99" }, "2026-12-11", byBot),
    [],
  );

  // Existing :TID: search still works within a scoped agent filter.
  assert.equal(taskRef(tasks[0]), "T042");
  const tidScoped = filterTasks(tasks, { ...DEFAULT_TASK_FILTERS, botId: "bot-alpha", query: "t042" }, "2026-12-11", byBot);
  assert.deepEqual(tidScoped.map((t) => t.title), ["Verify failover"]);
  assert.deepEqual(
    filterTasks(tasks, { ...DEFAULT_TASK_FILTERS, botId: "bot-beta", query: "t042" }, "2026-12-11", byBot),
    [],
  );
});

test("guardrails: h() only (#3), opt-in gate, no persistent scope storage, no hardcoded PARA names, 44px targets", () => {
  const root = join(import.meta.dirname, "..");
  const menusUi = readFileSync(join(root, "web", "ui", "menus.ts"), "utf8");
  const tasksUi = readFileSync(join(root, "web", "ui", "rooms-tasks.ts"), "utf8");
  const tasksLib = readFileSync(join(root, "web", "lib", "tasks.ts"), "utf8");
  const tasksCss = readFileSync(join(root, "web", "styles", "rooms-tasks.css"), "utf8");

  for (const [name, src] of [["menus.ts", menusUi], ["rooms-tasks.ts", tasksUi]] as const) {
    assert.doesNotMatch(src, /\.innerHTML\b|insertAdjacentHTML|DOMParser/, `${name} builds DOM with h() only (#3)`);
  }
  assert.doesNotMatch(tasksUi, /localStorage|sessionStorage/, "rooms-tasks.ts never persists scoped route in storage");
  assert.match(menusUi, /roomsEnabled\("tasks"\)[\s\S]*scopedTasksOwner\(owner\)/, "page menu gates scoped Tasks on Rooms tasks and non-vault owner");
  assert.doesNotMatch(tasksUi, /if\s*\(filters\.botId\s*&&\s*!candidateBotIds\.has\(filters\.botId\)\)/, "rooms-tasks.ts never silently clears active bot filter");
  assert.match(tasksUi, /taskRef\(task\)/, "preserves existing :TID: task reference integration");
  assert.match(tasksLib, /export function taskRef\(/, "preserves existing taskRef helper");
  assert.doesNotMatch(tasksLib, /\b(?:Projects|Areas|Resources)\//, "no organizing-method folder names in lib/tasks.ts (ADR 0005)");
  assert.match(tasksCss, /\.rooms-tasks\s+\.rt-link-btn[\s\S]*min-height:\s*var\(--tap\)/, "All tasks link button keeps >=44px target");
  assert.match(tasksCss, /\.rooms-tasks\s+\.rt-empty\s+\.btn[\s\S]*min-height:\s*var\(--tap\)/, "Empty-state All tasks button keeps >=44px target");
  assert.match(tasksCss, /\.rooms-tasks\s+\.rt-filter-active\.is-scoped/, "scoped bar styles stay under .rooms-tasks");
});
