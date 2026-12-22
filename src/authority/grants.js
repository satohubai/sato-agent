// The owner's grant: what was allowed, once. Inside it the authority says yes without asking anyone again.

import { norm } from "./jobs.js";
import { OPEN } from "./state.js";

export const GRANT_SCHEMA = "sato-agent.grant/v1";
export const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * @typedef {object} UnitCap  The only way to allow an asset that has no price.
 * @property {string} chain
 * @property {string} asset
 * @property {string|null} [payee]         null: any recipient.
 * @property {string|null} [per_tx_units]
 * @property {string} total_units          Cumulative: it never refills by itself.
 * @property {string|null} [since]         Count from this ISO time on (null: everything on record).
 *
 * @typedef {object} Grant
 * @property {"sato-agent.grant/v1"} schema
 * @property {string[]} chains
 * @property {string[]} operations
 * @property {{chain: string, asset: string}[]|null} assets   null: any asset.
 * @property {string[]|null} payees                           null: any recipient.
 * @property {number|null} max_usd_per_tx                     null: no limit.
 * @property {number|null} max_usd_per_day
 * @property {number|null} max_swaps_per_day
 * @property {number|null} max_turnover_usd_per_day           Swaps and bridges.
 * @property {number|null} max_fee_usd                        Per job: max_cost_usd - usd.
 * @property {number|null} max_slippage_bps
 * @property {UnitCap[]} unit_caps
 * @property {"auto"|"ask"} approval            The owner's `--approval` choice, as it is. Not a decision of the authority.
 * @property {"auto"|"ask"} purchase_approval
 * @property {string|null} expires_at
 * @property {string[]} off                     Operations the owner turned off, with the rule to name.
 * @property {{effective_at: string, grant: Grant}[]} [scheduled]  Raises that wait for their time.
 */

/** The operations that move value and so are held to the dollar limits. */
export const SPEND_OPERATIONS = Object.freeze(["send", "x402", "swap", "bridge", "order", "checkout"]);

const limit = (v, name) => {
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new TypeError(`grant.${name} must be a number of 0 or more, or null`);
  return v;
};
const texts = (v, name) => {
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && x)) throw new TypeError(`grant.${name} must be a list of text`);
  return v;
};
const units = (v, name) => {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || !/^\d+$/.test(v)) throw new TypeError(`grant.${name} must be a string of digits`);
  return v;
};

/** A grant in one shape. A limit left out is "no limit"; a list left out of `chains` or `operations` allows nothing. */
export function normalizeGrant(g) {
  if (!g || typeof g !== "object") throw new TypeError("a grant is needed");
  return {
    schema: GRANT_SCHEMA,
    chains: texts(g.chains ?? [], "chains"),
    operations: texts(g.operations ?? [], "operations"),
    off: texts(g.off ?? [], "off"),
    assets: g.assets == null ? null : g.assets.map((a) => ({ chain: a.chain, asset: norm(a.asset) })),
    payees: g.payees == null ? null : texts(g.payees, "payees").map(norm),
    max_usd_per_tx: limit(g.max_usd_per_tx, "max_usd_per_tx"),
    max_usd_per_day: limit(g.max_usd_per_day, "max_usd_per_day"),
    max_swaps_per_day: limit(g.max_swaps_per_day, "max_swaps_per_day"),
    max_turnover_usd_per_day: limit(g.max_turnover_usd_per_day, "max_turnover_usd_per_day"),
    max_fee_usd: limit(g.max_fee_usd, "max_fee_usd"),
    max_slippage_bps: limit(g.max_slippage_bps, "max_slippage_bps"),
    unit_caps: (g.unit_caps ?? []).map((c) => {
      if (!c.chain || !c.asset) throw new TypeError("a unit cap names one chain and one asset");
      const total = units(c.total_units, "unit_caps.total_units");
      if (total === null) throw new TypeError("a unit cap needs total_units");
      return { chain: c.chain, asset: norm(c.asset), payee: c.payee == null ? null : norm(c.payee), per_tx_units: units(c.per_tx_units, "unit_caps.per_tx_units"), total_units: total, since: c.since ?? null };
    }),
    approval: g.approval === "ask" ? "ask" : "auto",
    purchase_approval: g.purchase_approval === "auto" ? "auto" : "ask",
    expires_at: g.expires_at ?? null,
    ...(g.scheduled?.length ? { scheduled: g.scheduled.map((s) => ({ effective_at: s.effective_at, grant: normalizeGrant({ ...s.grant, scheduled: [] }) })) } : {}),
  };
}

/** The grant in force at `now`: the latest scheduled change whose time has come, or the grant itself. */
export function effectiveGrant(grant, now) {
  if (!grant) return null;
  let out = grant;
  let at = -Infinity;
  for (const s of grant.scheduled ?? []) {
    const t = Date.parse(s.effective_at);
    if (t <= now && t >= at) [out, at] = [s.grant, t];
  }
  return out;
}

/**
 * A reservation that was never sent: nothing can have left, because dispatch() comes before any signature. One day after it was
 * made it stops holding room, so a client that died there cannot block the owner's limits for good; dispatch() checks the limits
 * again, so sending it late still has to fit.
 */
const abandoned = (job, now) => job.state === "reserved" && now - Date.parse(job.reservation?.at ?? job.created_at) >= DAY_MS;

/**
 * Does this job hold part of the limits at `now`? A sent or unresolved one always; a reservation for 24 hours unless it is sent;
 * a settled one for 24 hours from the time it happened.
 */
export const counts = (job, now) => (OPEN.includes(job.state) && !abandoned(job, now)) || (job.state === "settled" && now - Date.parse(job.counted_at) < DAY_MS);

/**
 * What is taken of the rolling 24 hours at `now`: `{ usd_micro, held_micro, swaps, turnover_micro }`. `held_micro` is the part of
 * `usd_micro` that is older than 24 hours and counted only because its outcome is not proven.
 */
export function exposure(jobs, now) {
  const out = { usd_micro: 0, held_micro: 0, swaps: 0, turnover_micro: 0 };
  for (const job of jobs) {
    if (!counts(job, now) || !job.reservation) continue;
    const micro = job.reservation.usd_micro;
    const old = OPEN.includes(job.state) && now - Date.parse(job.reservation.at) >= DAY_MS;
    out.usd_micro += micro;
    if (old) out.held_micro += micro;
    if (job.terms.operation === "swap") out.swaps += 1;
    if (job.terms.operation === "swap" || job.terms.operation === "bridge") out.turnover_micro += micro;
  }
  return out;
}

/** The units a unit cap has already given away: every job it covers that may have moved, or has, however long ago. */
export function unitsUsed(jobs, cap, now) {
  const since = cap.since === null ? -Infinity : Date.parse(cap.since);
  let used = 0n;
  for (const job of jobs) {
    const { state, terms, created_at } = job;
    if ((!OPEN.includes(state) || abandoned(job, now)) && state !== "settled") continue;
    if (terms.chain !== cap.chain || terms.asset !== cap.asset || (cap.payee !== null && terms.payee !== cap.payee)) continue;
    if (terms.amount_units !== null && Date.parse(created_at) >= since) used += BigInt(terms.amount_units);
  }
  return used;
}
