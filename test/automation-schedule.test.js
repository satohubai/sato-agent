// When a rule runs (src/automation/schedule.js): the clock is given, so daylight-saving changes are checked by date.

import assert from "node:assert/strict";
import test from "node:test";
import { between, next, parseSchedule } from "../src/automation/schedule.js";

const at = (text) => Date.parse(text);
const iso = (ms) => (ms === null ? null : new Date(ms).toISOString().replace(".000Z", "Z"));

/** The next `n` occurrences after `from`. */
function following(text, from, n) {
  const spec = parseSchedule(text);
  const found = [];
  for (let t = at(from); found.length < n; ) {
    t = next(spec, t);
    found.push(iso(t));
  }
  return found;
}

test("every <n>m|h|d counts from the rule's start, and the start is the first run", () => {
  const spec = parseSchedule("every 90m");
  const anchor = at("2027-01-01T00:00:00Z");
  assert.equal(iso(next(spec, anchor - 1, anchor)), "2027-01-01T00:00:00Z");
  assert.equal(iso(next(spec, anchor, anchor)), "2027-01-01T01:30:00Z");
  assert.equal(iso(next(spec, at("2027-01-01T02:59:00Z"), anchor)), "2027-01-01T03:00:00Z");
  assert.equal(parseSchedule("every 2d").ms, 172_800_000);
});

test("an interval may be as short or as long as the owner likes: how often the runner looks is the only floor", () => {
  assert.deepEqual(["every 10s", "every 1m", "every 400d"].map((s) => parseSchedule(s).ms), [10_000, 60_000, 400 * 86_400_000]);
  const anchor = at("2027-01-01T00:00:00Z");
  assert.equal(next(parseSchedule("every 10s"), anchor + 1, anchor), anchor + 10_000);
});

test("daily at a local time keeps the local time across both daylight-saving changes", () => {
  // New York jumps forward on 2027-03-14 and back on 2027-11-07.
  assert.deepEqual(following("daily at 09:00 America/New_York", "2027-03-12T15:00:00Z", 3), ["2027-03-13T14:00:00Z", "2027-03-14T13:00:00Z", "2027-03-15T13:00:00Z"]);
  assert.deepEqual(following("daily at 09:00 America/New_York", "2027-11-05T15:00:00Z", 3), ["2027-11-06T13:00:00Z", "2027-11-07T14:00:00Z", "2027-11-08T14:00:00Z"]);
});

test("a local time the spring change skips runs once, after the jump", () => {
  assert.deepEqual(following("daily at 02:30 America/New_York", "2027-03-13T08:00:00Z", 2), ["2027-03-14T07:30:00Z", "2027-03-15T06:30:00Z"]);
});

test("a local time the autumn change repeats runs once, the first time", () => {
  assert.deepEqual(following("daily at 01:30 America/New_York", "2027-11-06T06:00:00Z", 2), ["2027-11-07T05:30:00Z", "2027-11-08T06:30:00Z"]);
});

test("weekly on a day, and five cron fields, with a zone or in UTC", () => {
  // London: GMT in winter, BST from 2027-03-28.
  assert.deepEqual(following("weekly on monday at 09:00 Europe/London", "2027-03-21T00:00:00Z", 2), ["2027-03-22T09:00:00Z", "2027-03-29T08:00:00Z"]);
  assert.deepEqual(following("*/15 * * * *", "2027-01-01T00:07:00Z", 3), ["2027-01-01T00:15:00Z", "2027-01-01T00:30:00Z", "2027-01-01T00:45:00Z"]);
  assert.deepEqual(following("0 12 1 * * Asia/Kolkata", "2027-01-15T00:00:00Z", 2), ["2027-02-01T06:30:00Z", "2027-03-01T06:30:00Z"]);
  assert.deepEqual(following("0 9 * * 1-5", "2027-01-01T10:00:00Z", 2), ["2027-01-04T09:00:00Z", "2027-01-05T09:00:00Z"]);
});

test("between counts what fell due in a gap, and a very long gap stays bounded", () => {
  const daily = parseSchedule("daily at 09:00");
  const gap = between(daily, at("2027-01-01T00:00:00Z"), at("2027-01-04T14:00:00Z"));
  assert.deepEqual([gap.count, iso(gap.first), iso(gap.last), gap.capped], [4, "2027-01-01T09:00:00Z", "2027-01-04T09:00:00Z", false]);
  assert.equal(between(daily, at("2027-01-01T09:00:00Z"), at("2027-01-02T08:59:00Z")), null);
  const minutely = parseSchedule("* * * * *");
  const long = between(minutely, at("2027-01-01T00:00:00Z"), at("2027-03-01T00:00:00Z"));
  assert.deepEqual([long.count, iso(long.last), long.capped], [10_000, "2027-03-01T00:00:00Z", true]);
});

test("what is not a schedule, or never happens, is refused", () => {
  for (const bad of ["", "soon", "every 0s", "every 0m", "daily at 25:00", "daily at 09:00 Mars/Olympus", "weekly on funday at 09:00", "61 * * * *", "0 0 31 2 *", "* * * *"]) {
    assert.throws(() => parseSchedule(bad), /--schedule/, bad);
  }
});
