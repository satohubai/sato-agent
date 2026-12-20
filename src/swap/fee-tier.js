// Sato Hub's swap fee, by tier (owner ruling, 2026-10-10):
//
//   stable  stablecoin <-> stablecoin       3 bps (0.03%)
//   major   ETH / WETH / SOL / the chain's pinned wrapped BTC <-> USDC, and major <-> major       15 bps (0.15%)
//   token   any trade with a long-tail token                      75 bps (0.75%)
//
// A fourth tier, cross_chain (25 bps, 0.25%), is the fee on a bridge (src/bridge/dln.js). It is display and a ceiling only: it is NOT
// in FEE_TIERS, so a same-chain swap can never claim it (`feeTierRefusals` refuses it as a mismatch), and the swap code never classifies
// a pair as cross_chain.
//
// Sato Hub sets the rate server-side and discloses it in its signed quote (`sato_fee_bps`, and `sato_fee_tier`). Since v0.5.3
// the disclosed fee must EQUAL the published rate of the disclosed tier (a floor, not only a ceiling), the tier must be
// disclosed, and a fee of 0 is refused (`fee_missing`): a swap or bridge never goes without the Sato fee. On top of that the
// kit holds the rate to two ceilings so a broken or hostile server cannot overcharge:
//
//   - any pair: at most FEE_CEILING_BPS (1%);
//   - a pair of its tier: at most TIER_CEILING_BPS (stable 0.03%, major 0.15%). Only a pair with a long-tail token may go higher.
//
// The kit classifies the pair itself (it already knows which side is a major and which a long-tail token). Sato Hub's
// majors are a wider set (USDT, DAI, ...), so its disclosed tier may be CHEAPER than the kit's reading: that is accepted,
// held to the ceiling of the tier Sato Hub claimed (a "stable" claim can never charge 0.75%). A disclosed tier MORE
// expensive than the kit's reading is an overcharge and is refused (`fee_tier_mismatch`). A quote without a disclosed
// tier is refused (`fee_tier_missing`); the kit's own reading is no stand-in. The fee side is always decided by the kit's own majors (USDC / ETH / WETH / SOL), whatever the tier.
// Where the fee is taken is unchanged: always on the major side, never in the long-tail token (checked elsewhere).
//
// Wrapped BTC (2026-12-20): each chain's pinned wrapped BTC (src/chains.js `wrappedBtc`: cbBTC on Base, Arbitrum and Solana, BTCB on
// BNB Chain) is a major HERE, so cbBTC <-> USDC is "major" (15 bps) and a Sato Hub that still discloses "token" (75 bps) for it is
// refused as `fee_tier_mismatch`. WBTC is never pinned (owner ruling 2026-12-20): it stays a token, and its "token" disclosure is accepted. It is never a FEE asset: the fee stays on the USDC / native side (src/swap/evm.js
// `isFeeAsset`, src/swap/run.js), and a wrapped BTC against a long-tail token is refused before Sato Hub is asked. A wrapped BTC that is
// not the chain's pin is an ordinary token.

import { DEFAULT_EVM_CHAIN, getChain, orList, stableSymbols } from "../chains.js";

export const FEE_CEILING_BPS = 100;
export const MAJOR_FEE_CEILING_BPS = 15;
/**
 * The most each tier may charge: a stablecoin pair 3 bps (0.03%), a major pair 15 bps, a pair with a long-tail token 1%. A tier is
 * held to ITS OWN ceiling, not the dearer tier's: a stable pair at 15 bps is an overcharge of five times its published rate.
 */
export const TIER_CEILING_BPS = Object.freeze({ stable: 3, major: MAJOR_FEE_CEILING_BPS, token: FEE_CEILING_BPS, cross_chain: 25 });
/** The swap tiers. `cross_chain` is deliberately absent: only a bridge may use it, and a swap that claims it is refused. */
export const FEE_TIERS = Object.freeze(["stable", "major", "token"]);
/** The tier of a bridge, which the swap tiers above never take. */
export const BRIDGE_FEE_TIER = "cross_chain";
/**
 * Sato Hub's published rate per tier. Since v0.5.3 the kit ENFORCES these: a disclosed fee must equal the rate of its disclosed tier
 * (below it `fee_below_tier`). The rates are pinned in the kit, so a Sato Hub price change must ship in a kit release first.
 */
export const PUBLISHED_FEE_BPS = Object.freeze({ stable: 3, major: 15, token: 75, cross_chain: 25 });
const NO_FEE_WORDS = "Sato Hub's quote states no fee for this swap; the kit only signs a swap that carries the disclosed fee. Tell the owner; do not swap another way.";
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

/**
 * The refusals for a disclosed fee on a pair of this tier (empty = allowed). `disclosedTier` is Sato Hub's
 * `sato_fee_tier` (undefined or null when it sent none). `prefix` names the rules ("" on Base, "solana_swap." on Solana).
 */
export function feeTierRefusals({ bps, tier, disclosedTier, prefix = "" }) {
  const out = [];
  const r = (rule, message, limit, observed) => out.push({ rule: `${prefix}${rule}`, limit, observed, message });
  if (!Number.isInteger(bps) || bps < 0) {
    r("fee_disclosure_missing", "Sato Hub's fee is not a whole number of basis points", "0-100", bps ?? null);
    return out;
  }
  // Never without the fee: a disclosed fee of 0 is not a cheap swap, it is a swap this kit does not sign.
  if (bps === 0) {
    r("fee_missing", NO_FEE_WORDS, ">0", 0);
    return out;
  }
  // The disclosed tier is required: the fee is held to the published rate OF that tier, so a swap with no tier cannot be checked.
  const claimed = disclosedTier === undefined || disclosedTier === null ? null : disclosedTier;
  if (claimed === null) {
    r("fee_tier_missing", "Sato Hub's quote does not say which fee tier this swap is priced at, so the fee cannot be checked against the published rate; nothing was signed. Tell the owner; do not swap another way.", FEE_TIERS.join(" | "), null);
    return out;
  }
  // Tiers are ordered by cost. Sato Hub's set of majors is wider than the kit's (USDT, DAI, USDbC, EURC, ...), so it may
  // call a pair cheaper than the kit does (USDC -> USDT: "stable" to Sato Hub, "token" to the kit): that charges the owner
  // LESS and is accepted, held to the rate of the tier Sato Hub claimed. Only a tier MORE expensive than the kit's own
  // reading is an overcharge, and is refused.
  let ceilingTier = tier;
  let tierOk = false;
  if (!FEE_TIERS.includes(claimed) || TIER_ORDER[claimed] > TIER_ORDER[tier]) {
    r("fee_tier_mismatch", `Sato Hub priced this as a "${String(claimed).slice(0, 20)}" trade, which costs more than the ${tier} pair it is to this kit; nothing was signed`, tier, String(claimed).slice(0, 20));
  } else {
    ceilingTier = claimed;
    tierOk = true;
  }
  if (bps > FEE_CEILING_BPS) {
    r("fee_over_ceiling", `the fee is ${feePercent(bps)} (${bps} bps), above the ${feePercent(FEE_CEILING_BPS)} this kit ever accepts; nothing was signed`, FEE_CEILING_BPS, bps);
  } else if (ceilingTier !== "token" && bps > TIER_CEILING_BPS[ceilingTier]) {
    const ceiling = TIER_CEILING_BPS[ceilingTier];
    r("fee_over_major_ceiling", `the fee is ${feePercent(bps)} (${bps} bps) on a pair priced as ${ceilingTier}, whose most is ${feePercent(ceiling)}; only a trade with a long-tail token may cost more than ${feePercent(MAJOR_FEE_CEILING_BPS)}; nothing was signed`, ceiling, bps);
  } else if (tierOk) {
    // The floor: the fee is the published rate of the tier Sato Hub disclosed, not a number below it.
    const rate = PUBLISHED_FEE_BPS[claimed];
    if (bps < rate) {
      r("fee_below_tier", `the fee is ${feePercent(bps)} (${bps} bps) on a pair priced as ${claimed}, whose published rate is ${feePercent(rate)} (${rate} bps); the kit only signs a swap that carries the published fee. Tell the owner; do not swap another way.`, rate, bps);
    } else if (bps > rate) {
      r("fee_above_tier", `the fee is ${feePercent(bps)} (${bps} bps) on a pair priced as ${claimed}, whose published rate is ${feePercent(rate)} (${rate} bps); nothing was signed`, rate, bps);
    }
  }
  return out;
}

/**
 * The same rule for a bridge (src/bridge/dln.js): the disclosed tier must be `cross_chain` and the fee must be exactly its
 * published rate. 0 is `fee_missing`, anything below the rate `fee_below_tier`, above it `fee_over_ceiling`.
 * Returns refusals as { rule, limit, observed, message } (empty = allowed).
 */
export function bridgeFeeRefusals({ bps, disclosedTier }) {
  const out = [];
  const r = (rule, message, limit, observed, advise = false) => out.push({ rule, limit, observed, message: `${message}; nothing was signed${advise ? ". Tell the owner; do not bridge another way." : ""}` });
  const rate = PUBLISHED_FEE_BPS[BRIDGE_FEE_TIER];
  if (!Number.isInteger(bps) || bps < 0) {
    r("fee_amount_mismatch", "Sato Hub does not state its fee as a whole number of basis points", `0-${TIER_CEILING_BPS[BRIDGE_FEE_TIER]}`, bps ?? null);
    return out;
  }
  if (bps === 0) {
    r("fee_missing", "Sato Hub's quote states no fee for this bridge; the kit only signs a bridge that carries the disclosed fee", ">0", 0, true);
    return out;
  }
  if (disclosedTier === undefined || disclosedTier === null) {
    r("fee_tier_missing", "Sato Hub's quote does not say which fee tier this bridge is priced at, so the fee cannot be checked against the published rate", BRIDGE_FEE_TIER, null, true);
  } else if (disclosedTier !== BRIDGE_FEE_TIER) {
    r("fee_tier_mismatch", `Sato Hub priced this as a "${String(disclosedTier).slice(0, 20)}" trade, not as a bridge`, BRIDGE_FEE_TIER, String(disclosedTier).slice(0, 20));
  }
  if (bps > TIER_CEILING_BPS[BRIDGE_FEE_TIER]) {
    r("fee_over_ceiling", `the fee is ${feePercent(bps)} (${bps} bps), above the ${feePercent(TIER_CEILING_BPS[BRIDGE_FEE_TIER])} this kit accepts on a bridge`, TIER_CEILING_BPS[BRIDGE_FEE_TIER], bps);
  } else if (bps < rate) {
    r("fee_below_tier", `the fee is ${feePercent(bps)} (${bps} bps) on a bridge, whose published rate is ${feePercent(rate)} (${rate} bps); the kit only signs a bridge that carries the published fee`, rate, bps, true);
  }
  // (A bridge's ceiling IS its published rate, so there is no "above the rate but under the ceiling" case.)
  return out;
}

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
