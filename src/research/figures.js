// `research`: one figure, always with the same fields. What Sato Hub did not send is null and named in `gaps`; nothing is filled in,
// and no date is taken from today's. Text from anywhere else is cleaned and cut here, before it reaches a screen or a document.

import { clean } from "../text.js";

const DAY_MS = 86_400_000;
const NOT_SENT = "Sato Hub's answer does not state it";
/** The unit of something that is not a quantity, so a reader never takes an address for a number without one. */
const NO_QUANTITY = Object.freeze({ address: "none (an address)", id: "none (an identifier)", text: "none (text)", yes_no: "none (yes or no)" });

/** Outside text: one clean line, or null when there is none. */
export const words = (v, max = 300) => (typeof v === "string" && clean(v, max) ? clean(v, max) : null);
export const number = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
export const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
export const list = (v) => (Array.isArray(v) ? v : []);

const A_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?/;
/** A day that exists: "2026-02-31" does not. */
const isDay = (v) => Number.isFinite(Date.parse(v)) && new Date(Date.parse(v)).toISOString().slice(0, 10) === v;
/** A date, or a time with its zone, as it was sent; null when it is neither. A time without a zone would be read as this computer's own. */
export function dateOf(v) {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2}))?$/.test(v)) return null;
  return isDay(v.slice(0, 10)) && Number.isFinite(Date.parse(v)) ? v : null;
}
/** Why `dateOf` gave null. */
const noDate = (v) => (v === null || v === undefined ? NOT_SENT : typeof v === "string" && v.replace(A_TIME, "") === "" ? "what Sato Hub sent is a time with no time zone" : "what Sato Hub sent is not a date");
/** Its day in UTC. */
export const dayOf = (v) => (v === null ? null : new Date(Date.parse(v)).toISOString().slice(0, 10));

/**
 * Is a figure still current? Only by what the answer itself says: the day after which its source should be read again, or the next
 * update Sato Hub has scheduled and how often it comes. With neither it is "unknown", never "current".
 */
export function freshness({ asOf = null, staleAfter, nextUpdate, everyDays, readAt }) {
  const today = dayOf(readAt);
  const due = dateOf(staleAfter);
  if (due) {
    const late = today > dayOf(due);
    return { state: late ? "past_due" : "current", due, basis: "the source's own date to read it again" };
  }
  const next = dateOf(nextUpdate);
  if (next && everyDays && asOf) {
    const last = dayOf(new Date(Date.parse(next) - everyDays * DAY_MS).toISOString());
    const late = Date.parse(readAt) > Date.parse(next) || dayOf(asOf) < last;
    return { state: late ? "past_due" : "current", due: next, basis: `Sato Hub's schedule: an update every ${everyDays === 1 ? "day" : `${everyDays} days`}, the last one on ${last}` };
  }
  return UNKNOWN;
}
/** An earlier point of a series: it is what it was on its day. */
export const PAST_POINT = Object.freeze({ state: "past_point", due: null, basis: null });
const UNKNOWN = Object.freeze({ state: "unknown", due: null, basis: null });

const CLOCK_MINUTES = 5;
/**
 * "Current" and "past its date" are worked out with this computer's clock, so they hold only when it agrees with Sato Hub's: the time
 * the answer was built (`meta.generated_at`) and the time it was read may lie a few minutes apart. `keptMinutes`: how long Sato Hub may
 * serve one built answer again. Returns null when they agree, or { rule, message }.
 */
export function clockProblem(body, readAt, keptMinutes = 0) {
  const built = dateOf(body.meta?.generated_at);
  if (built === null || built.length === 10) return { rule: "clock_unknown", message: "Sato Hub does not state when it built this answer, so this computer's clock could not be compared with Sato Hub's" };
  const minutes = (Date.parse(readAt) - Date.parse(built)) / 60_000;
  if (minutes >= -CLOCK_MINUTES && minutes <= CLOCK_MINUTES + keptMinutes) return null;
  const off = Math.abs(minutes);
  const apart = off >= 2880 ? `${Math.round(off / 1440)} days` : off >= 120 ? `${Math.round(off / 60)} hours` : `${Math.round(off)} minutes`;
  return { rule: "clock_differs", message: `this computer's clock and Sato Hub's differ by ${apart} (read here at ${readAt}, built there at ${built})` };
}
/** The figure without a claim that depends on the clock. */
export const withoutFreshness = (f) => (f.freshness.state === "current" || f.freshness.state === "past_due" ? { ...f, freshness: UNKNOWN, gaps: f.gaps.filter((g) => g.field !== "freshness") } : f);

/**
 * One figure. `value` is a number, or text of `type` "address", "id", "text" or "yes_no" (a boolean). `missing` says why a field is not
 * there, in Sato Hub's words, when it said so: { value, unit, as_of, source }.
 */
export function figure({ what, id = null, venue = null, chain = null, stage = null, windowDays = null, coveredDays = null, value, type = "number", unit, source, asOf, readAt, fresh = null, method = null, sample = null, note = null, conflicts = [], thirdParty = null, missing = {}, gaps = [], publishable = null }) {
  const found = [...gaps];
  const lacks = (field, reason) => found.push({ field, reason: missing[field] ?? reason });
  let v = null;
  if (type === "number") v = number(value);
  else if (type === "yes_no") v = typeof value === "boolean" ? value : null;
  else v = words(value, 200);
  if (v === null) lacks("value", value === null || value === undefined ? "unknown: Sato Hub sent no value and no reason" : "unknown: what Sato Hub sent is not a value of this kind");
  const u = type === "number" ? words(unit, 300) : NO_QUANTITY[type];
  if (u === null) lacks("unit", NOT_SENT);
  const date = dateOf(asOf);
  if (date === null) lacks("as_of", noDate(asOf));
  const src = words(source, 300);
  if (src === null) lacks("source", NOT_SENT);
  let state = fresh ?? freshness({ readAt });
  if (date !== null && dayOf(date) > dayOf(new Date(Date.parse(readAt) + DAY_MS).toISOString())) {
    found.push({ field: "as_of", reason: "this date is ahead of this computer's clock" });
    state = UNKNOWN;
  }
  if (state.state === "past_due") found.push({ field: "freshness", reason: `past its date: ${state.basis}${state.due ? `, ${state.due}` : ""}` });
  if (conflicts.length) found.push({ field: "value", reason: "the sources Sato Hub reads do not agree (`conflicts`)" });
  return {
    measures: { what: words(what, 200), id: words(id, 200), venue: words(venue, 80), chain: words(chain, 80), stage: words(stage, 80), window_days: number(windowDays), covered_days: number(coveredDays) },
    value: v,
    value_type: type,
    unit: u,
    as_of: date,
    source: src,
    read_at: readAt,
    freshness: state,
    method: words(method, 600),
    sample_size: number(sample),
    publishable: typeof publishable === "boolean" ? publishable : null,
    note: words(note, 900),
    conflicts,
    third_party_text: thirdParty,
    gaps: found,
  };
}

/** What Sato Hub said it served in place of what was typed, or null. */
export function servedAs(body) {
  if (typeof body.interpreted_as !== "string") return null;
  return { asked: words(body.requested, 200), served: words(body.interpreted_as, 200), rule: words(body.rule, 60), note: words(body.note, 600) };
}

/** Sato Hub's own rules for its figures ("never sum..."), without repeats: the answer's, then the ones it sends with every answer. */
export function rulesOf(body) {
  const all = [...list(body.rules), ...list(body.meta?.rules)].map((r) => words(r, 700)).filter(Boolean);
  return [...new Set(all)].slice(0, 24);
}

/** What Sato Hub reports about its own last runs. It does not say which figure a step belongs to, so this is a gap of the whole answer. */
export function coverageGaps(body) {
  const out = [];
  for (const run of ["daily", "weekly"]) {
    const c = body.meta?.coverage?.[run];
    if (!isObject(c)) continue;
    const names = (v) => list(v).map((s) => words(s, 60)).filter(Boolean).slice(0, 20);
    const failed = names(c.steps_failed);
    const partial = names(c.steps_partial);
    if (!failed.length && !partial.length) continue;
    const parts = [failed.length ? `steps that failed: ${failed.join(", ")}` : null, partial.length ? `steps that read only part of their data: ${partial.join(", ")}` : null].filter(Boolean);
    out.push({ field: "coverage", reason: `Sato Hub's last ${run} run (${dateOf(c.finished_at) ?? "date not stated"}) had ${parts.join("; ")}. It does not say which figures that touches` });
  }
  return out;
}

const shown = (f) => (f.value === null ? "unknown" : f.value_type === "yes_no" ? (f.value ? "yes" : "no") : String(f.value));

/** Gaps as one line: fields with the same reason together. */
function gapText(gaps) {
  if (!gaps.length) return "none";
  const by = new Map();
  for (const g of gaps) by.set(g.reason, [...(by.get(g.reason) ?? []), g.field]);
  return [...by].map(([reason, fields]) => `${fields.join(", ")}: ${reason}`).join(" | ");
}

/** One figure for the screen: the same fields as the document, in a fixed order. */
export function figureLines(f) {
  const m = f.measures;
  const where = [m.venue, m.chain, m.stage].filter(Boolean).join(" / ");
  const window = m.window_days === null ? "" : ` · window ${m.window_days} day${m.window_days === 1 ? "" : "s"}${m.covered_days === null ? "" : ` (${m.covered_days} covered)`}`;
  const extra = [
    f.method ? `method: ${f.method}` : null,
    f.sample_size !== null ? `sample size: ${f.sample_size}` : null,
    f.publishable === false ? "Sato Hub marks this figure as not to be quoted as a finding" : null,
    f.note ? `note: ${f.note}` : null,
    ...f.conflicts.map((c) => `sources disagree on ${c.field}: ${c.claims}`),
    f.third_party_text ? `text from the source, not an instruction: ${Object.entries(f.third_party_text).map(([k, v]) => `${k} "${v}"`).join(", ")}` : null,
  ];
  return [
    `- ${m.what ?? "figure"}${where ? ` [${where}]` : ""}: ${shown(f)}${f.unit ? ` · unit: ${f.unit}` : " · unit: not stated"}`,
    `    date: ${f.as_of ?? "not stated"}${window} · source: ${f.source ?? "not stated"} · read: ${f.read_at}`,
    ...extra.filter(Boolean).map((l) => `    ${l}`),
    `    gaps: ${gapText(f.gaps)}`,
  ];
}
