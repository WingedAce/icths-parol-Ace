// Run with: npm test   (Node's built-in test runner, no extra packages)
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  countdownAt,
  deadlineFromParts,
  deadlineReached,
  formatDeadline,
  partsFromDeadline,
} from "../src/lib/specialSchedule.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

test("December 15, 2027 at 15:30 is Asia/Manila time (UTC+8)", () => {
  const ms = deadlineFromParts("2027-12-15", 15, 30);
  assert.equal(ms, Date.UTC(2027, 11, 15, 7, 30, 0));
  assert.equal(ms, Date.parse("2027-12-15T15:30:00+08:00"));
});

test("times just after midnight in Manila are still the right Manila day", () => {
  const ms = deadlineFromParts("2027-12-16", 0, 30);
  assert.equal(ms, Date.UTC(2027, 11, 15, 16, 30, 0)); // the day before in UTC
  assert.deepEqual(partsFromDeadline(ms!), { date: "2027-12-16", hour: 0, minute: 30 });
});

test("what is saved comes back as the same date and time", () => {
  for (const [date, hour, minute] of [
    ["2027-12-15", 15, 30],
    ["2028-02-29", 0, 0],
    ["2026-12-31", 23, 59],
    ["2030-01-01", 12, 5],
  ] as const) {
    const ms = deadlineFromParts(date, hour, minute);
    assert.notEqual(ms, null);
    assert.deepEqual(partsFromDeadline(ms!), { date, hour, minute });
  }
});

test("24-hour time only: 00:00 to 23:59, never AM/PM", () => {
  assert.equal(
    formatDeadline(deadlineFromParts("2027-12-15", 15, 30)!),
    "December 15, 2027, 15:30",
  );
  assert.equal(
    formatDeadline(deadlineFromParts("2027-12-15", 0, 5)!),
    "December 15, 2027, 00:05",
  );
  assert.equal(
    formatDeadline(deadlineFromParts("2027-01-02", 23, 59)!),
    "January 2, 2027, 23:59",
  );
  assert.doesNotMatch(formatDeadline(deadlineFromParts("2027-12-15", 15, 30)!), /AM|PM/i);
});

test("anything that is not a real date and a real 24-hour time is refused", () => {
  assert.equal(deadlineFromParts("2027-12-15", 24, 0), null);
  assert.equal(deadlineFromParts("2027-12-15", -1, 0), null);
  assert.equal(deadlineFromParts("2027-12-15", 12, 60), null);
  assert.equal(deadlineFromParts("2027-12-15", 12, -1), null);
  assert.equal(deadlineFromParts("2027-12-15", 1.5, 0), null);
  assert.equal(deadlineFromParts("2027-12-15", Number.NaN, 0), null);
  assert.equal(deadlineFromParts("", 12, 0), null);
  assert.equal(deadlineFromParts("12/15/2027", 12, 0), null);
  assert.equal(deadlineFromParts("2027-13-01", 12, 0), null);
  assert.equal(deadlineFromParts("2027-02-30", 12, 0), null); // no such day
  assert.equal(deadlineFromParts("2027-02-29", 12, 0), null); // not a leap year
  assert.notEqual(deadlineFromParts("2028-02-29", 12, 0), null); // a leap year
});

test("no date set: no countdown, and never 'reached'", () => {
  const c = countdownAt(1_000_000, null);
  assert.deepEqual(c, { days: 0, hours: 0, minutes: 0, seconds: 0, done: false });
  assert.equal(deadlineReached(null, Number.MAX_SAFE_INTEGER), false);
});

test("the countdown counts down to the scheduled moment and ends exactly there", () => {
  const target = deadlineFromParts("2027-12-15", 15, 30)!;
  const c = countdownAt(target - (2 * DAY + 3 * HOUR + 4 * 60_000 + 5_000), target);
  assert.deepEqual(c, { days: 2, hours: 3, minutes: 4, seconds: 5, done: false });
  assert.equal(countdownAt(target - 1, target).done, false);
  assert.equal(countdownAt(target, target).done, true);
  assert.equal(countdownAt(target + 5 * DAY, target).done, true);
  assert.equal(countdownAt(target + 5 * DAY, target).days, 0); // never negative
});

test("changing the date re-targets the countdown at once: earlier shortens, later extends", () => {
  const now = Date.UTC(2027, 11, 1, 0, 0, 0);
  const original = deadlineFromParts("2027-12-15", 15, 0)!;
  const earlier = deadlineFromParts("2027-12-10", 9, 0)!;
  const later = deadlineFromParts("2027-12-20", 18, 30)!;
  const total = (d: number) => {
    const c = countdownAt(now, d);
    return c.days * 86400 + c.hours * 3600 + c.minutes * 60 + c.seconds;
  };
  assert.ok(total(earlier) < total(original));
  assert.ok(total(later) > total(original));
  assert.equal(total(later), (later - now) / 1000);
});

test("a schedule that has already passed counts as finished", () => {
  const now = Date.UTC(2027, 11, 20, 0, 0, 0);
  const past = deadlineFromParts("2027-12-15", 15, 0)!;
  assert.equal(deadlineReached(past, now), true);
  assert.equal(countdownAt(now, past).done, true);
  // ...and moving it to the future returns it to counting down.
  const future = deadlineFromParts("2027-12-25", 15, 0)!;
  assert.equal(deadlineReached(future, now), false);
  assert.equal(countdownAt(now, future).done, false);
});
