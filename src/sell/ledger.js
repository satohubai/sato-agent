// The seller's ledger, sales.jsonl in this agent's folder. It is apart from the spending ledger: nothing here is a spend or counts
// towards a limit. It keeps no signature and no payment payload: a digest of each payment so that it is used once, and the public
// values `sell resolve` needs to find that payment on the chain.
//
// Lines: `hold` (a payment that the facilitator verified was taken in hand, once), `sale` (where it stands: verified, delivered,
// settled, settle_failed, not_settled, or refunded-n/a when the payment verified and was never settled, so there is nothing to
// refund), and `refused` (a payment that did not verify; at most one a minute for each payer, and nothing was done for it).

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { unitsToText } from "../amount.js";
import { appendLine, home, readLines, withLock } from "../store.js";

export const salesFile = () => join(home(), "sales.jsonl");
const DAY_MS = 24 * 3_600_000;
/** A settlement is waited for 60 s. A sale still "delivered" after this never got its answer written. */
export const SETTLE_GIVEN_UP_MS = 120_000;

const read = () => readLines(salesFile());

const holdsOf = (rows) => rows.filter((r) => r?.type === "hold");
const countSince = (holds, since) => holds.filter((h) => Date.parse(h.ts) > since).length;

const refusal = ({ rows, bad }, key, maxPerDay, now) => {
  if (bad.length) return "unreadable";
  const holds = holdsOf(rows);
  if (holds.some((h) => h.key === key)) return "replay";
  if (maxPerDay !== null && countSince(holds, now - DAY_MS) >= maxPerDay) return "day_limit";
  return null;
};

/** Read only, before the facilitator is asked: why this payment cannot be taken ("replay", "day_limit", "unreadable"), or null. */
export const refusalFor = (key, maxPerDay, now = Date.now()) => refusal(read(), key, maxPerDay, now);

/**
 * Take one verified payment in hand, once: { ok: true, id }, or why not. "replay": this payment was taken before. "day_limit":
 * --max-per-day verified payments in the last 24 h. "unreadable": a line that cannot be read could be the one that says this
 * payment was used.
 */
export const reserve = ({ key, chain, network, amount, payer, payTo, token, proof = {}, maxPerDay, now = Date.now() }) =>
  withLock(
    () => {
      const why = refusal(read(), key, maxPerDay, now);
      if (why) return { ok: false, why };
      const id = randomUUID();
      appendLine(salesFile(), { type: "hold", id, ts: new Date(now).toISOString(), key, chain, network, asset: "USDC", token, pay_to: payTo, amount_atomic: amount, payer, ...proof });
      return { ok: true, id };
    },
    { name: "sales" },
  );

export const dayLimitReached = (maxPerDay, now = Date.now()) => maxPerDay !== null && countSince(holdsOf(read().rows), now - DAY_MS) >= maxPerDay;
export const unreadableLines = () => read().bad;

export const record = (id, status, more = {}) => appendLine(salesFile(), { type: "sale", id, ts: new Date().toISOString(), status, ...more });
export const refused = (payer, chain, reason) => appendLine(salesFile(), { type: "refused", ts: new Date().toISOString(), payer, chain, reason });

/** Each payment taken in hand with where it stands now. */
export function sales(rows = read().rows) {
  const byId = new Map(
    holdsOf(rows).map((h) => [
      h.id,
      { id: h.id, ts: h.ts, key: h.key, chain: h.chain, network: h.network, asset: h.asset, token: h.token ?? null, pay_to: h.pay_to ?? null, amount_atomic: h.amount_atomic, payer: h.payer ?? null, nonce: h.nonce ?? null, valid_before: h.valid_before ?? null, blockhash: h.blockhash ?? null, status: "unfinished", tx: null, reason: null, outcome_unknown: false },
    ]),
  );
  for (const r of rows) {
    const sale = r?.type === "sale" ? byId.get(r.id) : null;
    if (!sale) continue;
    sale.status = r.status;
    for (const field of ["payer", "tx"]) if (r[field]) sale[field] = r[field];
    // Why it stands where it does now: an answer found later takes the place of the doubt before it.
    sale.reason = r.reason ?? null;
    sale.outcome_unknown = Boolean(r.outcome_unknown);
  }
  return [...byId.values()];
}

/** The money may have moved and the ledger does not say whether it did. */
export const unresolved = (sale, now = Date.now()) => sale.outcome_unknown || (sale.status === "delivered" && now - Date.parse(sale.ts) > SETTLE_GIVEN_UP_MS);

export const shown = (s) => ({ id: s.id, ts: s.ts, status: s.status, chain: s.chain, asset: s.asset, amount: unitsToText(s.amount_atomic), payer: s.payer, tx: s.tx, reason: s.reason, outcome_unknown: s.outcome_unknown });

/** For `sell status`. Totals are of settled sales only, one per chain and asset, never added across them. */
export function summary(now = Date.now()) {
  const { rows, bad } = read();
  const all = sales(rows);
  const totals = new Map();
  for (const s of all.filter((x) => x.status === "settled")) {
    const key = `${s.chain} ${s.asset}`;
    const t = totals.get(key) ?? { chain: s.chain, asset: s.asset, settled: 0, units: 0n };
    t.settled += 1;
    t.units += BigInt(s.amount_atomic);
    totals.set(key, t);
  }
  const open = all.filter((s) => unresolved(s, now));
  return {
    ledger: salesFile(),
    totals: [...totals.values()].map(({ units, ...t }) => ({ ...t, amount: unitsToText(units) })),
    sales: all.length,
    recent: all.slice(-10).reverse().map(shown),
    failures: all.filter((s) => s.status !== "settled").slice(-10).reverse().map(shown),
    unresolved: open.length,
    unresolved_sales: open.slice(-10).reverse().map((s) => ({ ...shown(s), command: `sato-agent sell resolve ${s.id}` })),
    unreadable_lines: bad,
  };
}
