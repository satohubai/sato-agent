// Shared by the EVM and Solana halves of `send --asset`: a refusal in one line, a short address, the USD figure a coin counts as, and
// the shape of the ledger row a send writes.

import { Refused } from "../errors.js";
import { unitsToText } from "../amount.js";
import { priceName } from "../chains.js";
import { gasLine } from "../gas.js";
import { uncountedFindings, warningLines, warningsOf } from "../swap/warnings.js";
import { clean } from "../text.js";

/** A policy-style refusal (exit 3, nothing signed) with a rule name and a plain sentence. */
export const refuse = (rule, message, limit = null, observed = null) => new Refused([{ rule, limit, observed, message }]);

/** "0x6982…1933" / "DezX…B263": the first and last characters of an address or mint. */
export const shortId = (a, head = 6) => `${String(a).slice(0, head)}…${String(a).slice(-4)}`;

/** How a token that is not in the registry is named everywhere: its symbol AND its short address (a symbol is whatever its creator wrote). */
export const tokenLabel = (symbol, id, head = 6) => {
  const short = shortId(id, head);
  return !symbol || symbol === short ? short : `${symbol} ${short}`;
};

/** USD for a coin priced from an oracle: rounded UP to a micro-dollar, so a tiny send never counts as nothing. */
export const usdUp = (x) => Math.max(0.000001, Math.ceil(x * 1e6 - 1e-9) / 1e6);

/** `--amount all` (any letter case). */
export const isAll = (amount) => /^all$/i.test(String(amount ?? ""));

/** Said on every send, in its output and in its intent: a send is a plain transfer. */
export const NO_FEE_LINE = "No Sato Hub fee; network gas only.";

/** The sentence every send with no known price carries. */
export const UNPRICED_LINE = "Not counted against your USD limits (no price).";

/** Why a coin that has a price feed goes out with no price: the feed gave none (`err`: a PriceUnavailable). */
export const noPriceNow = (oracleAsset, err) => `there is no independent ${oracleAsset} price right now (${clean(err.message, 160)})`;

/**
 * What a send tells the owner before it is signed, none of it a refusal (src/swap/warnings.js). One warning today: a send with no known
 * price, when the owner set a limit in dollars it cannot be counted against. With no such limit there is nothing to say beyond UNPRICED_LINE.
 */
export const sendWarnings = ({ asset, unpriced, valuation }, policy) =>
  unpriced ? warningsOf(uncountedFindings(policy, "This send", valuation.why ?? `the kit has no price for ${asset.label}`)) : [];

/** The spend a send reserves against the limits and writes to the ledger: chain, asset (symbol plus address or mint), amount, USD (null when unpriced), and its warnings. */
export function ledgerSpend(plan) {
  return {
    kind: "send",
    chain: plan.chain,
    asset: plan.asset.label,
    asset_address: plan.asset.address ?? plan.asset.mint ?? null,
    amount: plan.amountText,
    usd: plan.unpriced ? null : plan.usd,
    // With no price, the exact units are what a standing unit cap counts over its 24 hours (src/authority/grants.js).
    ...(plan.unpriced ? { unpriced: true, amount_units: plan.units.toString() } : {}),
    to: plan.to,
    ...(plan.warnings?.length ? { warnings: plan.warnings } : {}),
  };
}

/** The intent an approval binds. A native `all` is bound as "all" (the gas it keeps moves with the fee); everything else by its exact amount. */
export function sendIntent(plan) {
  return {
    cmd: "send",
    chain: plan.chain,
    to: plan.to,
    amount: plan.all && plan.asset.kind === "native" ? "all" : plan.amountText,
    asset: plan.asset.id,
    fee: NO_FEE_LINE,
    ...(plan.received ? { received: plan.received.text } : {}),
    ...(plan.powers?.length ? { powers: plan.powers } : {}),
  };
}

/**
 * The ceiling an approval of this send carries, or null. A native `--amount all` is bound by the word "all" AND by the units computed when the
 * owner was asked: the gas it keeps rises and falls with the fee, so a re-run may send fewer units (gas rose) but never more.
 */
export const approvalBound = (plan) => (plan.all && plan.asset.kind === "native" ? { max_units: plan.units.toString(), asset: plan.asset.id } : null);

/** `verify` for `consumeApproval`: this send must not move more units than the owner was shown. */
export const verifyBound = (plan) => (bound) => {
  if (bound.asset !== plan.asset.id || !/^\d+$/.test(String(bound.max_units))) {
    throw refuse("approval_bound_mismatch", "this approval's limit does not fit this send; nothing was sent. Ask the owner again.");
  }
  if (plan.units > BigInt(bound.max_units)) {
    throw refuse("approval_bound_exceeded", `the amount is now larger than the ${unitsToText(BigInt(bound.max_units), plan.asset.decimals)} ${plan.asset.label} the owner approved; nothing was sent. Ask the owner again.`, unitsToText(BigInt(bound.max_units), plan.asset.decimals), plan.amountText);
  }
};

/** The lines a send is shown in, before it is approved or signed. */
export function sendLines(plan) {
  const where = plan.chain;
  const value = plan.unpriced
    ? UNPRICED_LINE
    : plan.valuation.basis === "stable"
      ? `Counts as $${plan.usd} against your USD limits (a stablecoin, 1:1).`
      : `Counts as about $${plan.usd} against your USD limits (${plan.valuation.oracle.asset} at $${Number(plan.valuation.oracle.usd).toFixed(2)}, ${priceName()}, ${plan.valuation.oracle.age_s} s old).`;
  const ceiling = approvalBound(plan);
  const fee = plan.gas_estimate ? [`  ${gasLine(plan.gas_estimate, plan.chain)}`] : [];
  return [`Send ${plan.amountText} ${plan.asset.label} on ${where} to ${plan.to}`, `  ${value}`, ...(ceiling ? [`  An approval of this covers at most ${plan.amountText} ${plan.asset.label}; if gas costs more when it is used, less is sent.`] : []), ...plan.notes.map((n) => `  ${n}`), ...warningLines(plan.warnings).map((l) => `  ${l}`), ...fee, `  ${NO_FEE_LINE}`];
}

/** The fields a send adds to its --json output. */
export function sendFields(plan) {
  return {
    chain: plan.chain,
    to: plan.to,
    asset: plan.asset.label,
    asset_address: plan.asset.address ?? plan.asset.mint ?? null,
    amount: plan.amountText,
    usd: plan.unpriced ? null : plan.usd,
    unpriced: plan.unpriced,
    sato_fee: NO_FEE_LINE,
    ...(plan.received ? { received: plan.received.text } : {}),
    ...(plan.stays ? { stays_for_gas: plan.stays.text } : {}),
    ...(plan.rent ? { recipient_account_rent_sol: plan.rent.text } : {}),
    ...(plan.gas_estimate ? { gas_estimate: plan.gas_estimate } : {}),
    notes: plan.notes,
    warnings: plan.warnings ?? [],
  };
}
