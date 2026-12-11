/** Pure tests for time formatting helpers (T2.7). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { agoLong, stamp } from "../web/lib/time.ts";

function localIso(year: number, month: number, day: number, hour: number, minute: number): string {
  return new Date(year, month - 1, day, hour, minute, 0, 0).toISOString();
}

test("stamp formats same-day timestamps as Today HH:MM", () => {
  const now = new Date(2026, 10, 26, 15, 30, 0, 0).getTime();
  assert.equal(stamp(localIso(2026, 11, 26, 9, 43), now), "Today 09:43");
  assert.equal(stamp(localIso(2026, 11, 26, 18, 5), now), "Today 18:05");
});

test("stamp formats previous-day timestamps as Yesterday HH:MM", () => {
  const now = new Date(2026, 10, 26, 15, 30, 0, 0).getTime();
  assert.equal(stamp(localIso(2026, 11, 25, 18, 2), now), "Yesterday 18:02");

  // Across a month boundary
  const marchFirst = new Date(2026, 2, 1, 10, 0, 0, 0).getTime();
  assert.equal(stamp(localIso(2026, 2, 28, 21, 15), marchFirst), "Yesterday 21:15");
});

test("stamp formats older dates with fixed English weekday and month names", () => {
  const now = new Date(2026, 10, 26, 15, 30, 0, 0).getTime();
  assert.equal(stamp(localIso(2026, 11, 23, 9, 43), now), "Mon 23 Nov 09:43");
  assert.equal(stamp(localIso(2026, 1, 5, 7, 9), now), "Mon 5 Jan 07:09");
});

test("stamp handles midnight boundaries accurately", () => {
  const justAfterMidnight = new Date(2026, 10, 26, 0, 1, 0, 0).getTime();
  assert.equal(stamp(localIso(2026, 11, 26, 0, 0), justAfterMidnight), "Today 00:00");
  assert.equal(stamp(localIso(2026, 11, 25, 23, 59), justAfterMidnight), "Yesterday 23:59");
  assert.equal(stamp(localIso(2026, 11, 25, 0, 0), justAfterMidnight), "Yesterday 00:00");
  assert.equal(stamp(localIso(2026, 11, 24, 23, 59), justAfterMidnight), "Tue 24 Nov 23:59");
});

test("agoLong spells out minutes, hours, and days cleanly (U2 fix 5)", () => {
  const now = Date.parse("2026-11-26T15:30:00.000Z");
  const before = (ms: number): string => new Date(now - ms).toISOString();
  assert.equal(agoLong(before(10_000), now, "recently"), "just now");
  assert.equal(agoLong(before(60_000), now, "recently"), "1 minute ago");
  assert.equal(agoLong(before(5 * 60_000), now, "recently"), "5 minutes ago");
  assert.equal(agoLong(before(3600_000), now, "recently"), "1 hour ago");
  assert.equal(agoLong(before(3 * 3600_000), now, "recently"), "3 hours ago");
  assert.equal(agoLong(before(24 * 3600_000), now, "recently"), "1 day ago");
  assert.equal(agoLong(before(2 * 24 * 3600_000), now, "recently"), "2 days ago");
  assert.equal(agoLong(undefined, now, "recently"), "recently");
});
