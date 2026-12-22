// The one check: may this job happen under this grant, now? A pure function: it reads no file, no clock and no network.
//
// It answers with refusals (empty = allowed). There is no "ask the owner" answer: what the grant covers is allowed without a
// question, and everything else, a missing price or a fact that could not be checked included, is refused with its reason.

import { effectiveGrant, exposure, SPEND_OPERATIONS, unitsUsed } from "./grants.js";
import { chargedMicro } from "./jobs.js";

const usdText = (micro) => micro / 1e6;
const cap = (usd) => Math.floor(usd * 1e6 + 1e-7); // a cap with more than six decimals rounds down, never up
const no = (rule, limit, observed, message) => ({ rule, limit, observed, message });

/**
 * @typedef {object} Context
 * @property {number} now
 * @property {import("./jobs.js").Job[]} jobs        Every job on record except the one being judged.
 * @property {boolean} [stopped]                     The owner's stop is on.
 * @property {string[]} [riskReducing]               Operations the owner delegated as exits: they go on while stopped, paused or frozen.
 * @property {string|null} [paused_until]            The pause after a repair, a restore or an upgrade.
 * @property {{rule: string, message: string}[]} [frozen]  Integrity problems with the folder.
 */

/**
 * @param {import("./grants.js").Grant|null} grant
 * @param {import("./jobs.js").Terms} terms   Normalized (normalizeTerms).
 * @param {Context} ctx
 * @returns {{rule: string, limit: *, observed: *, message: string}[]}
 */
export function checkAgainstGrant(grant, terms, ctx) {
  const { now, jobs, stopped = false, riskReducing = [], paused_until = null, frozen = [] } = ctx;
  const op = terms.operation;
  // An exit pays nobody and takes nothing from the limits, so nothing holds it back: an owner can always get out.
  if (riskReducing.includes(op) && !SPEND_OPERATIONS.includes(op) && terms.payee === null) return [];
  if (stopped) return [no("kit_stopped", null, null, "the kit was stopped; only the owner can resume it")];
  if (frozen.length) return frozen.map((f) => no(f.rule, f.limit ?? null, f.observed ?? null, f.message));
  if (paused_until !== null && now < Date.parse(paused_until)) return [no("spending_paused", paused_until, null, `spending is paused until ${paused_until}`)];
  const g = effectiveGrant(grant, now);
  if (!g) return [no("limits_not_set", null, null, "no grant is set: the owner sets the limits first")];
  if (g.expires_at !== null && !(now < Date.parse(g.expires_at))) return [no("grant_expired", g.expires_at, null, `the owner's grant ended at ${g.expires_at}`)];
  if (!g.chains.length) return [no("chains_not_set", null, null, "the grant names no chain")];

  const out = [];
  if (terms.expires_at !== null && !(now < Date.parse(terms.expires_at))) out.push(no("job_expired", terms.expires_at, null, `this job could be sent until ${terms.expires_at}`));
  if (terms.chain === null || !g.chains.includes(terms.chain)) out.push(no("chain_not_allowed", g.chains, terms.chain, `the grant covers ${g.chains.join(" and ")} only`));
  if (!SPEND_OPERATIONS.includes(op) || !g.operations.includes(op)) {
    const rule = g.off.includes(op) && op === "swap" ? "swaps_not_enabled" : g.off.includes(op) && op === "bridge" ? "bridges_not_enabled" : "operation_not_allowed";
    out.push(no(rule, g.operations, op, `the grant does not cover "${op}"`));
  }
  if (g.assets !== null && !g.assets.some((a) => a.chain === terms.chain && a.asset === terms.asset)) out.push(no("asset_not_allowed", g.assets, terms.asset, "the grant does not cover this asset on this chain"));
  // A swap pays a pinned router and a bridge a pinned contract, and both come back to the agent itself (src/policy.js).
  if (g.payees !== null && op !== "swap" && op !== "bridge" && (terms.payee === null || !g.payees.includes(terms.payee))) out.push(no("allow_recipients", g.payees, terms.payee, "recipient is not on the allowlist"));

  const e = exposure(jobs, now);
  if (terms.usd === null) unpriced(g, terms, jobs, now, out, ctx.exception);
  else if (!(terms.usd > 0)) out.push(no("amount", ">0", terms.usd, "amount must be positive"));
  else {
    const charged = chargedMicro(terms);
    const most = Math.max(terms.usd, terms.max_cost_usd ?? 0); // not rounded: a hair over the limit is over it
    if (g.max_usd_per_tx !== null && most > g.max_usd_per_tx) out.push(no("max_usd_per_tx", g.max_usd_per_tx, most, `over the per-transaction limit of $${g.max_usd_per_tx}`));
    if (g.max_usd_per_day !== null && e.usd_micro + charged > cap(g.max_usd_per_day)) {
      const held = e.held_micro ? `, of which $${usdText(e.held_micro)} is held for spends whose outcome is not known` : "";
      out.push(no("max_usd_per_day", g.max_usd_per_day, usdText(e.usd_micro + charged), `would bring the last 24 hours to $${usdText(e.usd_micro + charged)}, over the limit of $${g.max_usd_per_day} ($${usdText(e.usd_micro)} already taken${held})`));
    }
    if (g.max_turnover_usd_per_day !== null && (op === "swap" || op === "bridge") && e.turnover_micro + charged > cap(g.max_turnover_usd_per_day)) {
      out.push(no("max_turnover_usd_per_day", g.max_turnover_usd_per_day, usdText(e.turnover_micro + charged), `over the 24-hour turnover cap of $${g.max_turnover_usd_per_day}`));
    }
    if (g.max_fee_usd !== null) {
      if (terms.max_cost_usd === null) out.push(no("cost_unknown", g.max_fee_usd, null, "the grant caps fees and the most this job can cost is not known"));
      else if (Math.round((terms.max_cost_usd - terms.usd) * 1e6) > cap(g.max_fee_usd)) out.push(no("max_fee_usd", g.max_fee_usd, terms.max_cost_usd - terms.usd, `fees and costs are over the cap of $${g.max_fee_usd}`));
    }
  }
  if (op === "swap") {
    if (g.max_slippage_bps !== null) {
      if (terms.slippage_bps === null) out.push(no("max_slippage_bps", g.max_slippage_bps, null, "the grant caps slippage and this swap's slippage is not known"));
      else if (terms.slippage_bps > g.max_slippage_bps) out.push(no("max_slippage_bps", g.max_slippage_bps, terms.slippage_bps, `slippage of ${terms.slippage_bps} bps is over the owner's cap of ${g.max_slippage_bps} bps`));
    }
    if (g.max_swaps_per_day !== null && e.swaps + 1 > g.max_swaps_per_day) out.push(no("max_trades_per_day", g.max_swaps_per_day, e.swaps + 1, `would be swap number ${e.swaps + 1} in the last 24 hours; the owner's cap is ${g.max_swaps_per_day}`));
  }
  return out;
}

/** No price: only an explicit cap in the token's own units, for this chain and asset (and recipient, where the cap names one). */
function unpriced(g, terms, jobs, now, out, exception) {
  // The owner approved this very send: a cap of exactly these units, for this one job (kept on the job; it covers no other).
  if (exception && exception.by === "owner_approval" && exception.chain === terms.chain && exception.asset === terms.asset && exception.payee === terms.payee && terms.amount_units !== null && exception.units === terms.amount_units) return;
  const caps = g.unit_caps.filter((c) => c.chain === terms.chain && c.asset === terms.asset && (c.payee === null || c.payee === terms.payee));
  if (!caps.length) return void out.push(no("no_price", null, terms.asset, "this asset has no price and the grant has no limit in its own units for it, so it is not sent"));
  if (terms.amount_units === null || BigInt(terms.amount_units) === 0n) return void out.push(no("amount", ">0", terms.amount_units, "the exact amount in the token's units is needed for an asset with no price"));
  const amount = BigInt(terms.amount_units);
  for (const c of caps) {
    if (c.per_tx_units !== null && amount > BigInt(c.per_tx_units)) out.push(no("unit_cap_per_tx", c.per_tx_units, terms.amount_units, `over the per-transaction cap of ${c.per_tx_units} units`));
    const used = unitsUsed(jobs, c, now);
    if (used + amount > BigInt(c.per_24h_units)) out.push(no("unit_cap_per_day", c.per_24h_units, (used + amount).toString(), `would bring the last 24 hours of this asset to ${used + amount} units, over the cap of ${c.per_24h_units}`));
  }
}
