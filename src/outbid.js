// A wallet that is stuck behind its own token approval.
//
// A node can take a transaction and never put it in a block, and the chain then goes on answering with that transaction's nonce as
// the next one. Whatever the kit signs next gets the same nonce, and a node that still holds the old one refuses it ("replacement
// transaction underpriced") unless BOTH of its fees are at least 10% higher. Seen live on Optimism (2026-12-28): the approval of 0
// after a sale was never put in a block, and the next swap's approval was refused.
//
// So when the ledger says that one of the kit's OWN approvals was signed with the nonce the next transaction is about to use, that
// transaction bids higher. Two transactions with one nonce can never both land, so this cannot make anything happen twice.
//
// There is a ceiling: never more than MOST_TIMES what the network asks now. A fee that was recorded in a spike long ago, or that grew with
// every retry, is not paid on the ledger's word; the transaction then goes out at today's price, and if a node really still holds the
// old one it refuses, as before.
//
// Only for approvals (and the approval of 0 that takes one back): they move no money. A payment, a swap or a bridge order that was
// signed with this nonce may still be what the owner is waiting for, and is never outbid: the node's refusal stands.

import { DEFAULT_EVM_CHAIN } from "./chains.js";

const lc = (s) => String(s ?? "").toLowerCase();
const isNonce = (n) => Number.isSafeInteger(n) && n >= 0;
const isHash = (h) => typeof h === "string" && /^0x[0-9a-fA-F]{64}$/.test(h);
const wei = (v) => (typeof v === "string" && /^\d{1,30}$/.test(v) ? BigInt(v) : null);
const max = (a, b) => (a > b ? a : b);

/** What a signed transaction's ledger line says about its place in the queue: its nonce, and its fees per gas in wei, as text. */
export function queueFields(prepared) {
  const cap = prepared.maxFeePerGas ?? prepared.gasPrice;
  const tip = prepared.maxPriorityFeePerGas ?? prepared.gasPrice;
  return {
    tx_nonce: prepared.nonce,
    ...(typeof cap === "bigint" && typeof tip === "bigint" ? { tx_max_fee: cap.toString(), tx_tip: tip.toString() } : {}),
  };
}

/**
 * The same for an approval of 0. It shares its row with the swap or the bridge it follows, whose `tx_nonce` is what `reconcile` proves
 * things with, so it has names of its own.
 */
export const resetQueueFields = (at) => ({
  allowance_tx_nonce: at?.tx_nonce,
  ...(at?.tx_max_fee ? { allowance_tx_max_fee: at.tx_max_fee, allowance_tx_tip: at.tx_tip } : {}),
});

/**
 * The kit's own approvals that were signed by `wallet` on `chain` with `nonce`: [{ cap, tip }], null where the fees were not recorded.
 * Empty when there is none, and when anything else of this wallet was signed with that nonce.
 */
export function approvalsAt(rows, { chain, wallet, nonce }) {
  const first = new Map(); // id -> its chain and wallet, which only the first line of a spend carries
  const lastNonce = new Map(); // id -> the nonce of the last transaction signed for it
  const found = [];
  for (const r of rows) {
    if (!r?.id) continue;
    const of = first.get(r.id) ?? {};
    first.set(r.id, { chain: of.chain ?? r.chain, wallet: of.wallet ?? r.signer_address, kind: of.kind ?? r.kind });
    const spend = first.get(r.id);
    if (spend.kind === "x402") continue; // its transaction is the server's, never this wallet's
    if ((spend.chain ?? DEFAULT_EVM_CHAIN) !== chain || (spend.wallet && lc(spend.wallet) !== lc(wallet))) continue;
    if (isHash(r.tx) && isNonce(r.tx_nonce)) {
      lastNonce.set(r.id, r.tx_nonce);
      if (r.tx_nonce === nonce) {
        if (r.step !== "approve") return [];
        found.push({ cap: wei(r.tx_max_fee), tip: wei(r.tx_tip) });
      }
    }
    if (r.allowance === "reset_signed" && isHash(r.allowance_tx)) {
      // Kits before 0.7.4 did not write the nonce of an approval of 0. It is always the one after the last transaction of its spend.
      const at = isNonce(r.allowance_tx_nonce) ? r.allowance_tx_nonce : lastNonce.has(r.id) ? lastNonce.get(r.id) + 1 : null;
      if (at === nonce) found.push({ cap: wei(r.allowance_tx_max_fee), tip: wei(r.allowance_tx_tip) });
    }
  }
  return found;
}

/** The most a raised fee may be, as a multiple of what the network asks now. The whole price per gas is held to it, tip included. */
export const MOST_TIMES = 5n;

/** A quarter more than what is waiting (a node asks for a tenth), rounded up, and always more. */
const above = (v) => max((v * 5n + 3n) / 4n, v + 1n);

/**
 * Raise the fees of `prepared` (in place) above every approval of ours that holds its nonce. Where the ledger has no fees for one, twice
 * what the network asks now. True when it raised anything; false, and nothing changed, when that takes more than MOST_TIMES today's fee.
 *
 * The one waiting may be healthy: a second command, answered by a node that lags, can be given the nonce of an approval another command
 * is still waiting for. Outbidding it then stops that command before its swap or order is signed. No money is at risk.
 *
 * To be called before the fee is checked against the balance and the owner's cap, and before anything is signed.
 */
export function outbidOwnApproval(prepared, rows, { chain, wallet }) {
  if (!isNonce(prepared.nonce)) return false;
  const waiting = approvalsAt(rows, { chain, wallet, nonce: prepared.nonce });
  if (!waiting.length) return false;
  const raised = (now, field) => waiting.reduce((most, w) => max(most, w[field] === null ? max(now * 2n, now + 1n) : above(w[field])), now);
  if (typeof prepared.maxFeePerGas === "bigint" && typeof prepared.maxPriorityFeePerGas === "bigint") {
    const tip = raised(prepared.maxPriorityFeePerGas, "tip");
    const cap = max(raised(prepared.maxFeePerGas, "cap"), tip); // a tip above the cap is not a valid transaction
    if (cap > prepared.maxFeePerGas * MOST_TIMES) return false;
    prepared.maxFeePerGas = cap;
    prepared.maxPriorityFeePerGas = tip;
    return true;
  }
  if (typeof prepared.gasPrice === "bigint") {
    const price = max(raised(prepared.gasPrice, "cap"), raised(prepared.gasPrice, "tip"));
    if (price > prepared.gasPrice * MOST_TIMES) return false;
    prepared.gasPrice = price;
    return true;
  }
  return false;
}
