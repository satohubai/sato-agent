// The seller's ledger, sales.jsonl in this agent's folder. It is apart from the spending ledger: nothing here is a spend or counts
// towards a limit. It keeps no signature and no payment payload, only a digest of each payment so that it is used once.
//
// Lines: `hold` (a payment was taken in hand, before it was verified), `release` (it did not verify, so nothing was done and the
// buyer may send it again), `sale` (where it stands: verified, delivered, settled, settle_failed, or refunded-n/a when the payment
// verified and was never settled, so there is nothing to refund).

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { unitsToText } from "../amount.js";
import { appendLine, home, readLines, withLock } from "../store.js";

export const salesFile = () => join(home(), "sales.jsonl");
const DAY_MS = 24 * 3_600_000;

const read = () => readLines(salesFile());

/**
 * Take one payment in hand: { ok: true, id }, or why not. "replay": this payment was taken before. "day_limit": --max-per-day
 * payments that verified (or are being checked) in the last 24 h. "unreadable": a line that cannot be read could be the one that
 * says this payment was used.
 */
export const reserve = ({ key, chain, network, amount, payer, maxPerDay, now = Date.now() }) =>
  withLock(
    () => {
      const { rows, bad } = read();
      if (bad.length) return { ok: false, why: "unreadable" };
      const holds = liveHolds(rows);
      if (holds.some((h) => h.key === key)) return { ok: false, why: "replay" };
      if (maxPerDay !== null && countSince(holds, now - DAY_MS) >= maxPerDay) return { ok: false, why: "day_limit" };
      const id = randomUUID();
      appendLine(salesFile(), { type: "hold", id, ts: new Date(now).toISOString(), key, chain, network, asset: "USDC", amount_atomic: amount, payer });
      return { ok: true, id };
    },
    { name: "sales" },
  );

const liveHolds = (rows) => {
  const released = new Set(rows.filter((r) => r?.type === "release").map((r) => r.id));
  return rows.filter((r) => r?.type === "hold" && !released.has(r.id));
};
const countSince = (holds, since) => holds.filter((h) => Date.parse(h.ts) > since).length;

export const dayLimitReached = (maxPerDay, now = Date.now()) => maxPerDay !== null && countSince(liveHolds(read().rows), now - DAY_MS) >= maxPerDay;
export const unreadableLines = () => read().bad;

export const release = (id, reason) => appendLine(salesFile(), { type: "release", id, ts: new Date().toISOString(), reason });
export const record = (id, status, more = {}) => appendLine(salesFile(), { type: "sale", id, ts: new Date().toISOString(), status, ...more });

/** Each payment taken in hand with where it stands now. One with no later line is "unfinished": a run that stopped while verifying. */
export function sales(rows = read().rows) {
  const byId = new Map(liveHolds(rows).map((h) => [h.id, { id: h.id, ts: h.ts, chain: h.chain, asset: h.asset, amount_atomic: h.amount_atomic, payer: h.payer ?? null, status: "unfinished", tx: null, reason: null, outcome_unknown: false }]));
  for (const r of rows) {
    const sale = r?.type === "sale" ? byId.get(r.id) : null;
    if (!sale) continue;
    sale.status = r.status;
    for (const field of ["payer", "tx", "reason"]) if (r[field]) sale[field] = r[field];
    if (r.outcome_unknown) sale.outcome_unknown = true;
  }
  return [...byId.values()];
}

const shown = (s) => ({ ts: s.ts, status: s.status, chain: s.chain, asset: s.asset, amount: unitsToText(s.amount_atomic), payer: s.payer, tx: s.tx, reason: s.reason, outcome_unknown: s.outcome_unknown });

/** For `sell status`. Totals are of settled sales only, one per chain and asset, never added across them. */
export function summary() {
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
  return {
    ledger: salesFile(),
    totals: [...totals.values()].map(({ units, ...t }) => ({ ...t, amount: unitsToText(units) })),
    sales: all.length,
    recent: all.slice(-10).reverse().map(shown),
    failures: all.filter((s) => s.status !== "settled").slice(-10).reverse().map(shown),
    unreadable_lines: bad,
  };
}
