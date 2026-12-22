import assert from "node:assert/strict";
import { test } from "node:test";
import { homeAgenda, taskAgenda, type HomeAgenda } from "../src/vault/agenda.ts";
import { parseTasksRouteHash, tasksRouteHash, vaultTodayIso } from "../web/lib/tasks.ts";
import { makeVault } from "./helpers.ts";

const today = "2026-12-11";
const records = [
  { todo: "TODO", title: "Submit", scheduled: today + " Fri 09:30", deadline: "2026-12-15 Tue +1w" },
  { todo: "NEXT", title: "Read", scheduled: today, deadline: today },
  { todo: "WAITING", title: "Call", scheduled: "2026-12-10", deadline: "2026-12-17" },
  { todo: "TODO", title: "Old", scheduled: "2026-12-02", deadline: "2026-12-04" },
  { todo: "TODO", title: "Earlier", deadline: "2026-12-09" },
  { todo: "NEXT", title: "Too late", deadline: "2026-12-18" },
  { todo: "NEXT", title: "Unplanned" },
  { todo: "TODO", title: "Someday" },
  { title: "Checkbox" },
];

test("#26 agenda counts a task once per day and range, orders deadlines first and keeps the other date", () => {
  const original = JSON.stringify(records);
  const week = taskAgenda(records, today);
  assert.deepEqual(week.days.map(d => d.count), [2, 0, 0, 0, 1, 0, 1]);
  assert.deepEqual(week.week.map(r => r.task.title), ["Read", "Submit", "Call"]);
  assert.equal(week.weekCount, 3);
  assert.equal(week.week[1]!.date, today);
  assert.equal(week.week[1]!.deadline, "2026-12-15");
  assert.equal(week.week[2]!.scheduled, "2026-12-10");
  assert.deepEqual(week.deadlines.map(r => r.task.title), ["Earlier", "Old"]);
  assert.deepEqual(week.scheduled.map(r => r.task.title), ["Call", "Old"]);
  assert.deepEqual(week.next.map(r => r.task.title), ["Unplanned"]);
  const tue = taskAgenda(records, today, { day: "2026-12-15" });
  assert.deepEqual(tue.week.map(r => r.task.title), ["Submit"]);
  assert.equal(tue.week[0]!.date, "2026-12-15");
  assert.equal(tue.weekCount, 3);
  assert.deepEqual(tue.days, week.days);
  assert.deepEqual(taskAgenda(records, today, { from: "2026-12-18" }).week.map(r => r.task.title), ["Too late"]);
  assert.equal(JSON.stringify(records), original);
});

test("#26 weeks use the vault day across daylight saving, leap days and year boundaries", () => {
  const la = vaultTodayIso(new Date("2026-03-08T07:30:00Z"), "America/Los_Angeles");
  assert.equal(la, "2026-03-07");
  assert.equal(taskAgenda([], la).days[6]!.iso, "2026-03-13");
  assert.equal(taskAgenda([], "2028-02-25").days[4]!.iso, "2028-02-29");
  assert.equal(taskAgenda([], "2026-12-30").days[6]!.iso, "2027-01-05");
  const empty = homeAgenda([{ todo: "NEXT" }, { todo: "NEXT", deadline: "not a date" }, { todo: "TODO" }], today);
  assert.equal(empty.week, 0);
  assert.deepEqual(empty.preview, [{ todo: "NEXT" }]);
  assert.equal(homeAgenda(Array.from({ length: 12 }, () => ({ todo: "NEXT" })), today).preview.length, 3);
});

test("#26 only validated calendar dates, a known view and opaque project ID survive route parsing", () => {
  const hash = tasksRouteHash("b_7", { agenda: "week", from: "2026-12-30", day: "2027-01-05" });
  assert.equal(hash, "#/tasks?bot=b_7&agenda=week&from=2026-12-30&day=2027-01-05");
  assert.deepEqual(parseTasksRouteHash(hash), { view: "tasks", bot: "b_7", agenda: "week", from: "2026-12-30", day: "2027-01-05" });
  for (const bad of ["2026-02-29", "2026-01-01x", "9999-12-31", "../a", "notes.org", ""]) {
    assert.deepEqual(parseTasksRouteHash("#/tasks?bot=a/b&agenda=week&from=" + bad + "&day=2026-01-01&query=things"),
      { view: "tasks", agenda: "week" });
  }
  assert.equal(tasksRouteHash(undefined, { agenda: "week", from: today, day: "2026-12-18" }), "#/tasks?agenda=week&from=" + today);
  assert.deepEqual(parseTasksRouteHash("#/tasks?agenda=scheduled&from=" + today), { view: "tasks", agenda: "scheduled" });
  assert.deepEqual(parseTasksRouteHash("#/tasks?agenda=__proto__"), { view: "tasks" });
});

test("#26 the real Home preview uses the same bounded open rows and revisions as Tasks, with no legacy change", async () => {
  const fx = await makeVault({ start: "2026-12-11T18:15:00Z", files: {
    "Projects/One/A.org": [
      ...Array.from({ length: 12 }, (_, i) => "* TODO Earlier " + i + "\nDEADLINE: <2026-11-01 Sun>"),
      "* TODO Current\nSCHEDULED: <2026-12-11 Fri> DEADLINE: <2026-12-30 Wed>",
      "* TODO Soon\nDEADLINE: <2026-12-15 Tue>",
      "* DONE Omit\nDEADLINE: <2026-12-15 Tue>",
      ...Array.from({ length: 510 }, (_, i) => "* NEXT Later " + i),
    ].join("\n") + "\n",
  } });
  try {
    const { app } = fx;
    const legacy = app.today();
    const rooms = app.today(undefined, { rooms: true });
    const agenda = rooms.agenda as HomeAgenda<{ title: string; source_hash?: string }>;
    assert.equal(legacy.agenda, undefined);
    assert.deepEqual(rooms.next_actions, legacy.next_actions);
    assert.equal(agenda.today, today);
    assert.equal(agenda.listed, 500);
    assert.equal(rooms.tasks_open, 524);
    assert.deepEqual(agenda, homeAgenda(app.tasks().tasks, today));
    assert.deepEqual(agenda.preview.map(t => t.title), ["Current", "Soon"]);
    assert.match(agenda.preview[0]!.source_hash!, /^[a-f0-9]{64}$/);
    assert.equal(agenda.deadlines, 12);
    assert.equal(agenda.scheduled, 0);
    fx.clock.advance(86_400_000);
    const next = app.today(undefined, { rooms: true }).agenda as typeof agenda;
    assert.equal(next.today, "2026-12-12");
    assert.equal(next.scheduled, 1);
    assert.equal(next.week, 1);
  } finally { await fx.close(); }
});
