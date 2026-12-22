// `research compare`: one stage of one venue on two chains, side by side, from one answer. It names every reason not to compare before it
// shows anything: a missing or stale reading, another unit, day, window or method, or two readings for the same thing. It never sums,
// never ranks and never says what to do about a difference.

import { clean } from "../text.js";
import { ResearchStop, ask } from "./client.js";
import { clockProblem, coverageGaps, dateOf, dayOf, rulesOf, words } from "./figures.js";
import { chainKey, economyFigure, economyRows, plain } from "./topics.js";

const said = (v) => (v === null ? "not stated" : v);

/** Every reason these two readings cannot be compared: [{ rule, message }]. `sides` is [{ name, rows: [figure] }, ...]. */
export function whyNot(sides) {
  const out = [];
  const no = (rule, message) => out.push({ rule, message });
  for (const { name, rows } of sides) {
    if (!rows.length) no("reading_missing", `Sato Hub has no reading for ${name}`);
    else if (rows.length > 1) no("sources_conflict", `Sato Hub sent ${rows.length} readings for ${name} (${rows.map((f) => said(f.value)).join(", ")}) and does not say which one holds`);
  }
  if (out.length) return out;
  for (const { name, rows: [f] } of sides) {
    if (f.value === null) no("reading_missing", `the value for ${name} is unknown`);
    if (f.conflicts.length) no("sources_conflict", `the sources for ${name} do not agree`);
    if (f.as_of === null) no("date_missing", `the reading for ${name} has no date`);
    if (f.unit === null) no("unit_missing", `the reading for ${name} has no unit`);
    if (f.source === null) no("source_missing", `the reading for ${name} names no source`);
    if (f.freshness.state === "past_due") no("reading_stale", `the reading for ${name} is past its date (${f.as_of}; ${f.freshness.basis})`);
    else if (f.freshness.state !== "current") no("freshness_unknown", `it cannot be told whether the reading for ${name} is current`);
    if (f.publishable !== true) no("sample_too_small", `Sato Hub ${f.publishable === false ? "marks" : "does not clear"} the reading for ${name}${f.publishable === false ? " as not to be quoted as a finding" : " to be quoted as a finding"}${f.sample_size === null ? "" : ` (sample size ${f.sample_size})`}`);
  }
  const [a, b] = sides.map((s) => s.rows[0]);
  const names = sides.map((s) => s.name).join(" and ");
  if (a.unit !== null && b.unit !== null && a.unit !== b.unit) no("unit_differs", `${names} are counted in different units ("${a.unit}" and "${b.unit}")`);
  if (a.as_of !== null && b.as_of !== null && dayOf(a.as_of) !== dayOf(b.as_of)) no("date_differs", `${names} were read on different days (${dayOf(a.as_of)} and ${dayOf(b.as_of)})`);
  // A window of 0 days is one reading at one moment. For any other, how much of it was read has to be stated and be the same.
  const span = (f) => `${said(f.measures.window_days)} days, ${said(f.measures.covered_days)} covered`;
  const unstated = (f) => f.measures.window_days === null || (f.measures.window_days > 0 && f.measures.covered_days === null);
  if (a.measures.window_days !== b.measures.window_days || a.measures.covered_days !== b.measures.covered_days) no("window_differs", `${names} cover different windows (${span(a)}; ${span(b)})`);
  else if (unstated(a)) no("window_unknown", `Sato Hub does not state how much of its window each reading covers (${span(a)})`);
  if (a.method === null || b.method === null) no("method_unknown", `Sato Hub does not state how ${a.method === null && b.method === null ? "either" : "one"} of them was measured`);
  else if (a.method !== b.method) no("method_differs", `${names} were not measured the same way`);
  return out;
}

const places = (v) => {
  const [, decimals = "", power = "0"] = /^-?\d+(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(v)) ?? [];
  return Math.min(100, Math.max(0, decimals.length - Number(power)));
};
/** a - b with as many decimal places as the longer of the two: whole numbers stay exact, and 88.3 - 75 is 13.3. */
export const minus = (a, b) => (Number.isInteger(a) && Number.isInteger(b) ? a - b : Number((a - b).toFixed(Math.max(places(a), places(b)))));

/** Reasons that rest on this computer's clock. When the clock itself is in doubt they say nothing more. */
const BY_THE_CLOCK = new Set(["reading_stale", "freshness_unknown"]);

export async function compare({ venue, stage, chains }, ctx) {
  const body = await ask("economy", { venue, response_format: "json" }, ctx);
  const readAt = ctx.now();
  const rows = economyRows(body);
  const other = body.venues.find((v) => plain(v.id) !== plain(venue));
  if (other) throw new ResearchStop(3, "response_mismatch", `Sato Hub's answer is not about what was asked, so it is not shown: it is about the venue ${clean(other.id, 60)}, not ${clean(venue, 60)}.`);
  const ofStage = rows.filter((r) => plain(r.s.stage) === plain(stage));
  // A row that names no chain is not a reading for either one.
  const sameChain = (row, name) => chainKey(row.chain) !== "" && chainKey(row.chain) === chainKey(name);
  const sides = chains.map((name) => ({ name: clean(name, 60), rows: ofStage.filter((r) => sameChain(r, name)).map((r) => economyFigure(body, r.venue, r.chain, r.s, readAt)) }));
  const clock = clockProblem(body, readAt);
  const reasons = clock ? [clock, ...whyNot(sides).filter((r) => !BY_THE_CLOCK.has(r.rule))] : whyNot(sides);
  if (reasons.length) {
    const text = `These two readings are not compared, because ${reasons.map((r) => r.message).join("; ")}. Each one alone: research economy --venue ${clean(venue, 40)} --stage ${clean(stage, 60)}`;
    throw new ResearchStop(3, reasons[0].rule, text, { refused: reasons.map((r) => ({ rule: r.rule, limit: null, observed: null, message: r.message })) });
  }
  const figures = sides.map((s) => s.rows[0]);
  const [a, b] = figures;
  const v = body.venues[0];
  return {
    figures,
    comparison: {
      difference: minus(a.value, b.value),
      unit: /^percent\b/i.test(a.unit) ? "percentage points" : a.unit,
      is: `${a.measures.chain} minus ${b.measures.chain}`,
      as_of: dayOf(a.as_of),
      note: "Two readings of the same stage side by side. The difference says nothing about why they differ or what to do.",
    },
    gaps: coverageGaps(body),
    rules: rulesOf(body),
    notes: [v?.headline_safe ? `How Sato Hub says this venue may be quoted: ${words(v.headline_safe, 400)}` : null].filter(Boolean),
    served_as: null,
    answer_built_at: dateOf(body.meta?.generated_at),
    signature: "not_sent",
    read_at: readAt,
  };
}
