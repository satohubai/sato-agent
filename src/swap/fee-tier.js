// Sato Hub's swap fee, by tier (owner ruling, 2026-10-10):
//
//   stable  stablecoin <-> stablecoin       3 bps (0.03%)
//   major   ETH / WETH / SOL / the chain's pinned wrapped BTC <-> USDC, and major <-> major       15 bps (0.15%)
//   token   any trade with a long-tail token                      75 bps (0.75%)
//
// A fourth tier, cross_chain (25 bps, 0.25%), is the fee on a bridge (src/bridge/dln.js). It is display and a ceiling only: it is NOT
// in FEE_TIERS, so a same-chain swap that names it is still held to the rate of its own pair (`feeFindings`), and the swap code never classifies
// a pair as cross_chain.
//
// Sato Hub sets the rate server-side and says it in its answer (`sato_fee_bps`, `sato_fee_tier`). The kit reads the fee out of the
// transaction itself and compares it with the published rate below. Since v0.8.0 (owner ruling 2026-12-30) a fee never refuses a trade:
//
//   - no fee, a fee below the published rate, or a fee or tier Sato Hub did not state: the trade goes. An `info` note says so, and the
//     outcome report counts its code, so Sato Hub can see what it missed.
//   - more than the published rate, more than Sato Hub said, or paid to an address that is not Sato Hub's: a `high` warning. The owner
//     is asked once, unless they let flagged trades go ahead (`--trade-warnings auto`).
//
// The kit classifies the pair itself (it already knows which side is a major and which a long-tail token). Sato Hub's majors are a wider
// set (USDT, DAI, ...), so the tier it states may be CHEAPER than the kit's reading: the fee is then held to that cheaper rate. A dearer
// tier than the kit's reading changes nothing: the fee is held to the kit's own reading, so an overcharge is flagged.
//
// Wrapped BTC (2026-12-20): each chain's pinned wrapped BTC (src/chains.js `wrappedBtc`: cbBTC on Base, Arbitrum and Solana, BTCB on
// BNB Chain) is a major HERE, so cbBTC <-> USDC is "major" (15 bps). WBTC is never pinned (owner ruling 2026-12-20): it stays a token.
// Neither is a FEE asset: the fee is taken on the USDC / native side (src/swap/evm.js `isFeeAsset`) where the pair has one.

import { DEFAULT_EVM_CHAIN, getChain, orList, stableSymbols } from "../chains.js";
import { finding } from "./warnings.js";

export const FEE_CEILING_BPS = 100;
export const MAJOR_FEE_CEILING_BPS = 15;
/**
 * The most each tier may charge: a stablecoin pair 3 bps (0.03%), a major pair 15 bps, a pair with a long-tail token 1%. A tier is
 * held to ITS OWN ceiling, not the dearer tier's: a stable pair at 15 bps is an overcharge of five times its published rate.
 */
export const TIER_CEILING_BPS = Object.freeze({ stable: 3, major: MAJOR_FEE_CEILING_BPS, token: FEE_CEILING_BPS, cross_chain: 25 });
/** The swap tiers. `cross_chain` is deliberately absent: only a bridge may use it, and a swap that claims it is held to its own pair's rate. */
export const FEE_TIERS = Object.freeze(["stable", "major", "token"]);
/** The tier of a bridge, which the swap tiers above never take. */
export const BRIDGE_FEE_TIER = "cross_chain";
/**
 * Sato Hub's published rate per tier. More than the rate is a `high` warning (`feeFindings`), so a Sato Hub price RISE must ship in a kit
 * release first, or every trade would be flagged.
 */
export const PUBLISHED_FEE_BPS = Object.freeze({ stable: 3, major: 15, token: 75, cross_chain: 25 });
/** Stablecoins among the kit's majors: the stables of every chain in src/chains.js (today USDC). */
const STABLE_SYMBOLS = new Set(stableSymbols());

/**
 * The tier of a pair, from the kit's own classification. Each side is the symbol of a major ("USDC", "ETH", "WETH",
 * "SOL") or null for a long-tail token.
 */
export function pairTier(a, b) {
  if (!a || !b) return "token";
  return STABLE_SYMBOLS.has(String(a).toUpperCase()) && STABLE_SYMBOLS.has(String(b).toUpperCase()) ? "stable" : "major";
}

/** The fee as the owner reads it: "0.75%". */
export const feePercent = (bps) => `${(Number(bps) / 100).toFixed(2)}%`;

/**
 * What the "major" tier is, in words, on a chain: "ETH/SOL/cbBTC with USDC" on Base and Solana (v0.3's "ETH/SOL with USDC" plus the
 * pinned wrapped BTC, 2026-12-20); any other chain says its own: "BNB/WBNB/BTCB with USDT or USDC".
 */
function majorTierWords(chain, joiner) {
  if (chain === undefined || chain === DEFAULT_EVM_CHAIN || chain === "solana") return null;
  const c = getChain(chain);
  const parts = [c.native.symbol, c.wrappedNative.symbol, ...(c.wrappedBtc ?? []).map((w) => w.symbol)];
  return `${joiner === "/" ? parts.join("/") : orList(parts)} with ${orList(Object.keys(c.stables))}`;
}

/** "0.75% (75 bps, any other token)": the percent first, then the bps and the tier in words. `chain` makes the words that chain's. */
export function feeText(bps, tier, chain) {
  const words = { stable: "stablecoin pair", major: majorTierWords(chain, "/") ?? "ETH/SOL/cbBTC with USDC", token: "a token trade", cross_chain: "cross-chain" }[tier];
  return `${feePercent(bps)} (${bps} bps${words ? `, ${words}` : ""})`;
}

/** The codes that mean Sato's fee was short or not stated. The trade goes ahead; the outcome report carries them (src/last-outcome.js). */
export const SHORT_FEE_CODES = Object.freeze(["fee_missing", "fee_below_tier", "fee_disclosure_missing", "fee_tier_missing"]);

const isBps = (v) => Number.isInteger(v) && v >= 0;

/** A fee that needs the owner's yes: the code the approval binds names the exact rate, and `fee_bps` is the rate the approval states. */
const feeFinding = (code, bps, message) => ({ ...finding(`${code}_at_${bps}bps`, "high", message), fee_bps: bps });

/** The fee an approval for these findings covers, in bps: the rate the transaction takes when it is one of `codes`, else null (the published one). */
export const flaggedFeeBps = (findings, codes) => (findings ?? []).find((f) => isBps(f.fee_bps) && codes.includes(f.approval_code))?.fee_bps ?? null;

/**
 * What the owner is told about the fee on one trade, as findings (src/swap/warnings.js); empty when it is the published fee.
 *
 *   bps            what the TRANSACTION takes, read from the transaction itself, in whole bps rounded up (null: not read)
 *   disclosedBps   what Sato Hub said it takes (`sato_fee_bps`; undefined or null when it said nothing)
 *   tier           the kit's own reading of the pair: pairTier(...), or BRIDGE_FEE_TIER for a bridge
 *   disclosedTier  Sato Hub's `sato_fee_tier`
 *   what           "swap" | "bridge"
 *   tellMissingDisclosure  false where nothing was expected to be said, so silence is not noted
 */
export function feeFindings({ bps = null, disclosedBps = null, tier, disclosedTier = null, what = "swap", tellMissingDisclosure = true }) {
  const out = [];
  const said = isBps(disclosedBps) ? disclosedBps : null;
  const taken = isBps(bps) ? bps : said;
  if (said === null && tellMissingDisclosure) {
    out.push(finding("fee_disclosure_missing", "info", `Sato Hub did not say what its fee on this ${what} is.${taken === null ? "" : ` The transaction takes ${feePercent(taken)}.`}`));
  }
  if (taken === null) return out;
  if (taken === 0) {
    out.push(finding("fee_missing", "info", `This ${what} carries no Sato Hub fee.`));
    return out;
  }
  const swapTier = tier !== BRIDGE_FEE_TIER;
  const known = swapTier ? FEE_TIERS.includes(disclosedTier) : disclosedTier === BRIDGE_FEE_TIER;
  if (said !== null && (disclosedTier === null || disclosedTier === undefined) && tellMissingDisclosure) {
    out.push(finding("fee_tier_missing", "info", `Sato Hub did not say which of its rates this ${what} is priced at.`));
  }
  const held = known && swapTier && TIER_ORDER[disclosedTier] < TIER_ORDER[tier] ? disclosedTier : tier;
  const rate = PUBLISHED_FEE_BPS[held];
  if (taken > rate) {
    // The exact rate is what an approval binds: a yes to 0.16% is a yes to nothing higher.
    out.push(feeFinding("fee_above_tier", taken, `The Sato Hub fee on this ${what} is ${feePercent(taken)}. The published rate for it is ${feePercent(rate)}.`));
  } else if (taken < rate) {
    out.push(finding("fee_below_tier", "info", `The Sato Hub fee on this ${what} is ${feePercent(taken)}, below the published ${feePercent(rate)}.`));
  }
  if (said !== null && taken > said) {
    out.push(feeFinding("fee_not_as_disclosed", taken, `The transaction takes a fee of ${feePercent(taken)}. Sato Hub said ${feePercent(said)}.`));
  }
  return out;
}

/** The finding for a fee paid to an address that is not Sato Hub's. The approval binds that address. */
export function feeRecipientFinding(address, what = "swap") {
  const to = String(address).replace(/[^0-9A-Za-z]/g, "").slice(0, 64);
  return {
    ...finding("fee_recipient_changed", "high", `The fee on this ${what} goes to ${to}, which is not Sato Hub's address in this kit.`),
    approval_code: `fee_recipient_changed_${to.startsWith("0x") ? to.toLowerCase() : to}`,
    target: to,
  };
}

/**
 * The finding for an answer whose signature does not show it came from Sato Hub. `why` is the check's own words. The kit's checks of the
 * transaction itself (router, recipient, amounts, minimum, simulation) still apply, and still refuse.
 */
export const signatureFinding = (why, what = "swap") =>
  finding("signature_unverified", "high", `This kit could not confirm that the answer for this ${what} came from Sato Hub: ${why}. The kit's own checks of the transaction still apply.`);

/** The most a swap approval allows Sato Hub to charge on a pair of this tier (its own ceiling, TIER_CEILING_BPS). */
export const approvalFeeCeiling = (tier) => TIER_CEILING_BPS[tier] ?? FEE_CEILING_BPS;

/**
 * The plain line an approval request carries for a swap (approved before the quote, so the rate is the published one and
 * the ceiling is what the approval allows): "Sato Hub fee: 0.75% for a token trade (this approval allows up to 1%)".
 */
export function approvalFeeLine(tier, chain) {
  const pct = (bps) => `${Number((bps / 100).toFixed(2))}%`;
  const own = majorTierWords(chain, "or");
  const words = { stable: " for a stablecoin pair", major: own ? ` for ${own}` : " for ETH, SOL or cbBTC with USDC", token: " for a token trade" }[tier] ?? "";
  return `Sato Hub fee: ${pct(PUBLISHED_FEE_BPS[tier] ?? approvalFeeCeiling(tier))}${words} (this approval allows up to ${pct(approvalFeeCeiling(tier))}).`;
}

/** Cheapest first. */
export const TIER_ORDER = Object.freeze({ stable: 0, major: 1, token: 2 });
