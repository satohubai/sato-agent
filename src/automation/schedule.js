// When a rule runs: `every 30s|15m|2h|1d`, `daily at HH:MM [zone]`, `weekly on <day> at HH:MM [zone]`, or five cron fields
// (`minute hour day-of-month month day-of-week [zone]`). Pure: the caller gives the clock. A zone is an IANA name; with none it is UTC.
//
// Daylight saving: a local time that does not exist (the hour skipped in spring) runs at the same distance after the jump
// (02:30 becomes 03:30); a local time that happens twice (autumn) runs once, the first time.

import { UsageError } from "../errors.js";

const UNIT = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const DAY_MS = 86_400_000;
/** No more occurrences than this are counted one by one after a long gap. */
export const COUNT_CAP = 10_000;

const bad = (why) => new UsageError(`--schedule: ${why}. It takes "every 30s|15m|2h|1d", "daily at 09:00 America/Chicago", "weekly on monday at 09:00 Europe/London" or five cron fields "0 9 * * 1 [zone]"`);

function zone(name = "UTC") {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: name }).resolvedOptions().timeZone;
  } catch {
    throw bad(`"${String(name).slice(0, 40)}" is not a time zone`);
  }
}

/** One cron field as a sorted list of numbers. `*`, `*\/n`, `a-b`, `a-b/n` and commas. */
function field(text, min, max, what) {
  const found = new Set();
  for (const part of text.split(",")) {
    const m = /^(\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(part);
    if (!m) throw bad(`the ${what} field "${text.slice(0, 20)}" is not understood`);
    const from = m[1] === "*" ? min : Number(m[2]);
    const to = m[1] === "*" ? max : m[3] !== undefined ? Number(m[3]) : m[4] !== undefined ? max : from;
    const step = m[4] === undefined ? 1 : Number(m[4]);
    if (from < min || to > max || from > to || step < 1) throw bad(`the ${what} field goes from ${min} to ${max}`);
    for (let n = from; n <= to; n += step) found.add(n);
  }
  return [...found].sort((a, b) => a - b);
}

function cron(minute, hour, dom, month, dow, tz) {
  const spec = {
    kind: "cron",
    minute: field(minute, 0, 59, "minute"),
    hour: field(hour, 0, 23, "hour"),
    dom: field(dom, 1, 31, "day-of-month"),
    month: field(month, 1, 12, "month"),
    dow: [...new Set(field(dow, 0, 7, "day-of-week").map((d) => d % 7))],
    anyDom: dom === "*",
    anyDow: dow === "*",
    tz: zone(tz),
  };
  // A date that never happens (31 February) would be searched for for ever.
  if (next(spec, Date.UTC(2026, 0, 1)) === null) throw bad("this never happens");
  return spec;
}

export function parseSchedule(text) {
  const t = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!t || t.length > 100) throw bad("a schedule is needed");
  let m = /^every (\d{1,5}) ?([smhd])$/i.exec(t);
  if (m) {
    // Any interval: how often it really runs is up to what calls the runner (`auto daemon` looks as often as the shortest one asks).
    const ms = Number(m[1]) * UNIT[m[2].toLowerCase()];
    if (!(ms > 0)) throw bad("the interval is above 0");
    return { kind: "every", ms };
  }
  m = /^daily at (\d{1,2}):(\d{2})(?: (\S+))?$/i.exec(t);
  if (m) return cron(String(Number(m[2])), String(Number(m[1])), "*", "*", "*", m[3]);
  m = /^weekly on ([a-z]+) at (\d{1,2}):(\d{2})(?: (\S+))?$/i.exec(t);
  if (m) {
    const day = DAYS.findIndex((d) => d === m[1].toLowerCase() || d.slice(0, 3) === m[1].toLowerCase());
    if (day < 0) throw bad(`"${m[1].slice(0, 20)}" is not a day`);
    return cron(String(Number(m[3])), String(Number(m[2])), "*", "*", String(day), m[4]);
  }
  const f = t.split(" ");
  if ((f.length === 5 || f.length === 6) && f.slice(0, 5).every((x) => /^[\d*,/-]+$/.test(x))) return cron(f[0], f[1], f[2], f[3], f[4], f[5]);
  throw bad(`"${t.slice(0, 40)}" is not a schedule`);
}

const formatters = new Map();
/** The wall clock of `tz` at instant `at`, as if it were UTC milliseconds. */
function wall(at, tz) {
  if (!formatters.has(tz)) formatters.set(tz, new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }));
  const p = Object.fromEntries(formatters.get(tz).formatToParts(new Date(at)).map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second);
}

/** The instant at which `tz`'s clock reads `local` (wall time as UTC milliseconds). */
export function zonedToUtc(local, tz) {
  const offset = (at) => wall(at, tz) - at;
  const before = offset(local - DAY_MS);
  const after = offset(local + DAY_MS);
  const exact = [local - before, local - after].filter((at) => wall(at, tz) === local);
  return exact.length ? Math.min(...exact) : local - before;
}

function matches(spec, date) {
  if (!spec.month.includes(date.getUTCMonth() + 1)) return false;
  const dom = spec.dom.includes(date.getUTCDate());
  const dow = spec.dow.includes(date.getUTCDay());
  // As cron does: with both days restricted, either one will do.
  if (!spec.anyDom && !spec.anyDow) return dom || dow;
  return dom && dow;
}

/**
 * The first occurrence strictly after `after` (milliseconds), or null. `anchor` is when the rule started: an `every` schedule counts
 * from it, and the anchor itself is its first occurrence.
 */
export function next(spec, after, anchor = 0) {
  if (spec.kind === "every") return after < anchor ? anchor : anchor + (Math.floor((after - anchor) / spec.ms) + 1) * spec.ms;
  const start = new Date(wall(after, spec.tz));
  let day = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()) - DAY_MS;
  for (let i = 0; i < 366 * 5; i++, day += DAY_MS) {
    if (!matches(spec, new Date(day))) continue;
    // With one offset for the days around this one there is no clock change to work out time by time (a `* * * * *` schedule
    // has 1,440 times a day, and asking the zone about each one took seconds per call).
    const offset = wall(day - DAY_MS, spec.tz) - (day - DAY_MS);
    const steady = wall(day + 2 * DAY_MS, spec.tz) - (day + 2 * DAY_MS) === offset;
    const toUtc = steady ? (local) => local - offset : (local) => zonedToUtc(local, spec.tz);
    let found = null;
    for (const h of spec.hour) {
      for (const m of spec.minute) {
        const at = toUtc(day + h * UNIT.h + m * UNIT.m);
        if (at > after && (found === null || at < found)) found = at;
        // In order when the offset is steady: the first one past `after` is the answer.
        if (steady && found !== null) return found;
      }
    }
    if (found !== null) return found;
  }
  return null;
}

/**
 * The occurrences after `after` up to and including `upto`: `{ count, first, last }` (null when there are none). `capped` says the
 * count stopped at COUNT_CAP; `last` is still the latest occurrence.
 */
export function between(spec, after, upto, anchor = 0) {
  const first = next(spec, after, anchor);
  if (first === null || first > upto) return null;
  if (spec.kind === "every") {
    const last = anchor + Math.floor((upto - anchor) / spec.ms) * spec.ms;
    return { count: Math.round((last - first) / spec.ms) + 1, first, last, capped: false };
  }
  let count = 0;
  let last = first;
  for (let at = first; at !== null && at <= upto; at = next(spec, at)) {
    last = at;
    if (++count >= COUNT_CAP) {
      // Too many to count: the latest one is looked for near the end.
      for (let back = DAY_MS; back <= upto - at; back *= 2) {
        let found = null;
        for (let x = next(spec, upto - back); x !== null && x <= upto; x = next(spec, x)) found = x;
        if (found !== null) return { count, first, last: found, capped: true };
      }
      return { count, first, last, capped: true };
    }
  }
  return { count, first, last, capped: false };
}
