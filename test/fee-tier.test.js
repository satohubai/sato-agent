// Sato Hub's tiered swap fee (owner ruling 2026-10-10): 0.03% stable pairs, 0.15% majors, 0.75% any long-tail token.
// Since v0.8.0 the fee never stops a trade by itself: a lower or missing one is a note (`info`), a higher one than published or than
// disclosed asks the owner (`high`). Offline.

import assert from "node:assert/strict";
import test from "node:test";
import { freshHome } from "./helpers.js";

freshHome();
const F = await import("../src/swap/fee-tier.js");
const S = await import("../src/swap/solana.js");
const { swapIntent, swapLines } = await import("../src/swap/run.js");

const seen = (x) => x.map((f) => `${f.severity}:${f.approval_code}`);
const fee = (bps, tier, disclosedTier = tier, disclosedBps = bps) => seen(F.feeFindings({ bps, tier, disclosedTier, disclosedBps }));

test("the kit's own tier for a pair: stable, major or token", () => {
  assert.equal(F.pairTier("USDC", "USDC"), "stable");
  assert.equal(F.pairTier("USDC", "ETH"), "major");
  assert.equal(F.pairTier("WETH", "USDC"), "major");
  assert.equal(F.pairTier("SOL", "USDC"), "major");
  assert.equal(F.pairTier("ETH", "WETH"), "major");
  assert.equal(F.pairTier("USDC", null), "token");
  assert.equal(F.pairTier(null, "SOL"), "token");
});

test("every published rate, on its own tier, says nothing", () => {
  assert.deepEqual(F.PUBLISHED_FEE_BPS, { stable: 3, major: 15, token: 75, cross_chain: 25 });
  for (const [tier, bps] of Object.entries(F.PUBLISHED_FEE_BPS)) assert.deepEqual(fee(bps, tier), [], tier);
});

test("a fee above the published rate asks, and the yes is bound to the exact rate: a yes to 0.16% is a yes to nothing higher", () => {
  assert.deepEqual(fee(76, "token"), ["high:fee_above_tier_at_76bps"]);
  assert.deepEqual(fee(101, "token"), ["high:fee_above_tier_at_101bps"]);
  assert.deepEqual(fee(4000, "token"), ["high:fee_above_tier_at_4000bps"]);
  assert.deepEqual(fee(16, "major"), ["high:fee_above_tier_at_16bps"]);
  assert.deepEqual(fee(100, "major"), ["high:fee_above_tier_at_100bps"], "1% is not covered by a yes to 0.16%");
  assert.deepEqual(fee(4, "stable"), ["high:fee_above_tier_at_4bps"], "a stable pair is held to its own rate, not the major one");
  assert.deepEqual(fee(26, "cross_chain"), ["high:fee_above_tier_at_26bps"]);
});

test("a lower fee, or none, is a note and never a question", () => {
  for (const [bps, tier] of [[10, "token"], [5, "major"], [1, "stable"], [10, "cross_chain"]]) assert.deepEqual(fee(bps, tier), ["info:fee_below_tier"], `${tier} at ${bps}`);
  for (const tier of ["stable", "major", "token", "cross_chain"]) assert.deepEqual(fee(0, tier), ["info:fee_missing"], tier);
});

test("what Sato Hub did not say is a note; the rate read from the transaction is still held to the published one", () => {
  assert.deepEqual(seen(F.feeFindings({ bps: 15, tier: "major" })), ["info:fee_disclosure_missing"]);
  assert.deepEqual(seen(F.feeFindings({ bps: 90, tier: "major" })), ["info:fee_disclosure_missing", "high:fee_above_tier_at_90bps"]);
  assert.deepEqual(fee(15, "major", null), ["info:fee_tier_missing"]);
  assert.deepEqual(seen(F.feeFindings({ bps: 15, tier: "major", tellMissingDisclosure: false })), []);
});

test("a transaction that takes more than Sato Hub said asks, whatever the rate; one that takes less does not", () => {
  assert.deepEqual(fee(75, "token", "token", 10), ["high:fee_not_as_disclosed_at_75bps"]);
  assert.deepEqual(fee(90, "token", "token", 75), ["high:fee_above_tier_at_90bps", "high:fee_not_as_disclosed_at_90bps"]);
  assert.deepEqual(fee(75, "token", "token", 80), []);
});

test("a cheaper tier Sato Hub names is the one the fee is held to; a dearer or unknown one is not", () => {
  assert.deepEqual(fee(3, "token", "stable"), []);
  assert.deepEqual(fee(75, "token", "stable"), ["high:fee_above_tier_at_75bps"], "a stable claim never charges 0.75%");
  assert.deepEqual(fee(75, "major", "token"), ["high:fee_above_tier_at_75bps"], "naming a dearer tier does not raise the rate");
  assert.deepEqual(fee(75, "major", "premium"), ["high:fee_above_tier_at_75bps"]);
  assert.deepEqual(fee(25, "major", "cross_chain"), ["high:fee_above_tier_at_25bps"], "a swap never gets the bridge rate");
});

test("a fee to an address that is not Sato Hub's asks, and the yes is bound to that address", () => {
  const f = F.feeRecipientFinding("0x000000000000000000000000000000000000dEaD");
  assert.deepEqual([f.severity, f.code, f.approval_code], ["high", "fee_recipient_changed", "fee_recipient_changed_0x000000000000000000000000000000000000dead"]);
});

test("one stablecoin for another with neither a main asset of the chain (USDT to DAI) is a swap like any other", async () => {
  const { sizeSwap } = await import("../src/swap/run.js");
  const USDT = "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2";
  const DAI = "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb";
  const policy = { chains: ["base"], max_usd_per_tx: null, max_usd_per_day: null, swaps_off: false };
  const resolveBaseToken = async (a) => ({ address: a, symbol: a === USDT ? "USDT" : "DAI", name: null, decimals: 6, major: false, native: false });
  const sized = await sizeSwap({ chain: "base", from: USDT, to: DAI, amount: "10" }, { policy, resolveBaseToken });
  assert.equal(sized.amount, "10");
});

test("the fee is shown as a percent and in bps", () => {
  assert.equal(F.feePercent(75), "0.75%");
  assert.equal(F.feePercent(15), "0.15%");
  assert.equal(F.feePercent(3), "0.03%");
  assert.equal(F.feeText(75, "token"), "0.75% (75 bps, a token trade)");
  const lines = swapLines({ chain: "solana", venue: "jupiter", sell: { asset: "USDC", amount: "20" }, buy: { asset: "BONK", quoted: "1", minimum: "1", slippage_bps: 150 }, usd_held_to_limits: 20, usd_basis: "usdc_amount", sato_fee: { bps: 75, tier: "token", asset: "USDC", disclosure: null }, simulation: {} });
  assert.ok(lines.includes("Sato Hub fee: 0.75% (75 bps, a token trade), taken in USDC, never in the token."));
});

test("Solana, where the kit builds the fee in itself: what Sato Hub stated, the published rate when it said nothing, never above 1%", () => {
  const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const SOL = "So11111111111111111111111111111111111111112";
  const TOKEN = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
  const pair = { mintIn: USDC, mintOut: SOL, tier: "major" };
  assert.equal(S.solanaFeeBps({ ...pair, stated: 5 }), 5);
  assert.equal(S.solanaFeeBps({ ...pair, stated: 0 }), 0, "a waived fee is not charged");
  assert.equal(S.solanaFeeBps({ ...pair, stated: null }), 15);
  assert.equal(S.solanaFeeBps({ ...pair, stated: 400 }), 100);
  assert.equal(S.solanaFeeBps({ mintIn: TOKEN, mintOut: "11111111111111111111111111111111", tier: "token", stated: 75 }), 0, "neither side has a fee account");
});

test("the approval line uses the published table and the tier ceiling", () => {
  assert.equal(F.approvalFeeLine("token"), "Sato Hub fee: 0.75% for a token trade (this approval allows up to 1%).");
  assert.equal(F.approvalFeeLine("major"), "Sato Hub fee: 0.15% for ETH, SOL or cbBTC with USDC (this approval allows up to 0.15%).");
  assert.equal(F.approvalFeeLine("stable"), "Sato Hub fee: 0.03% for a stablecoin pair (this approval allows up to 0.03%).");
});

test("the approval intent binds the fee tier and the most that tier may cost", () => {
  const sized = (fromKind, toKind, from, to) => ({ chain: "base", from, to, fromAsset: { kind: fromKind, id: "a" }, toAsset: { kind: toKind, id: "b" }, amount: "1", slippageBps: 50, longTail: fromKind === "token" || toKind === "token" });
  const token = swapIntent(sized("major", "token", "USDC", "DEGEN 0x4ed4…efed"));
  assert.equal(token.fee_tier, "token");
  assert.equal(token.fee_max_bps, 100);
  const major = swapIntent(sized("major", "major", "USDC", "ETH"));
  assert.equal(major.fee_tier, "major");
  assert.equal(major.fee_max_bps, 15);
});
