// Wrapped BTC as a major (owner rulings 2026-12-20), offline: the pins (cbBTC on Base, Arbitrum and Solana, BTCB on BNB Chain; never WBTC),
// sizing a swap from BTC/USD, the fee TIER (major) and the fee SIDE (never the BTC), a wrapped BTC against a long-tail token refused before
// Sato Hub is asked, the Solana fee accounts unchanged, and WBTC staying a token whose "token" disclosure is accepted.
// Sends of wrapped BTC (priced, counted against the limits) are in test/send-asset-evm.test.js and test/send-asset-solana.test.js.

import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { getAddress } from "viem";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { freshHome, raisesInForce } from "./helpers.js";

freshHome();
const { initWallet } = await import("../src/wallet.js");
const { setPolicy: setPolicyAt } = await import("../src/policy.js");
const setPolicy = raisesInForce(setPolicyAt);
const { Refused } = await import("../src/errors.js");
const { PriceUnavailable } = await import("../src/price.js");
const chains = await import("../src/chains.js");
const evm = await import("../src/swap/evm.js");
const sol = await import("../src/swap/solana.js");
const { USDC_MINT } = await import("../src/solana.js");
const { pairTier, feeText } = await import("../src/swap/fee-tier.js");
const { sizeSwap, prepareSwap } = await import("../src/swap/run.js");

initWallet();
setPolicy({ chains: "base,bnb,arbitrum,polygon,solana", perTx: "100", perDay: "300", swaps: "on", swapSlippageBps: "100", maxTradesPerDay: "20" });
globalThis.fetch = async (url) => assert.fail(`a test made a network request: ${url}`);

const CBBTC = "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf";
const CBBTC_MINT = "cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij";
const BTCB = "0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c";
const WBTC_ARB = "0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f";
const WBTC_POL = "0x1BFD67037B42Cf73acF2047067bd4F2C47D9BfD6";
const DEGEN = "0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed";
const BONK_MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

const rules = async (p) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof Refused) return e.refusals.map((r) => r.rule);
    throw e;
  }
  return [];
};

/** A chain stand-in that answers the token reads resolveBaseToken makes. `tokens`: address -> { decimals, symbol, name }. */
function pubWith(tokens) {
  const info = Object.fromEntries(Object.entries(tokens).map(([a, t]) => [a.toLowerCase(), t]));
  return {
    getCode: async ({ address }) => (info[address.toLowerCase()] ? "0x6080" : "0x"),
    readContract: async ({ address, functionName }) => {
      const t = info[address.toLowerCase()];
      if (!t) throw new Error("no such token");
      if (functionName === "decimals") return t.decimals;
      if (functionName === "symbol") return t.symbol;
      if (functionName === "name") return t.name ?? t.symbol;
      throw new Error(`unexpected ${functionName}`);
    },
  };
}
const basePub = () => pubWith({ [CBBTC]: { decimals: 8, symbol: "cbBTC" }, [DEGEN]: { decimals: 18, symbol: "DEGEN" } });

/** A Solana RPC that answers getAccountInfo for a mint (82-byte layout). */
function mintRpc(mints) {
  const acct = ({ decimals, program = TOKEN_PROGRAM_ADDRESS, freeze = false }) => {
    const raw = Buffer.alloc(82);
    raw[44] = decimals;
    raw[45] = 1;
    if (freeze) {
      raw.writeUInt32LE(1, 46);
      Buffer.alloc(32, 7).copy(raw, 50);
    }
    return { owner: program, data: [raw.toString("base64"), "base64"], lamports: 1_461_600n };
  };
  return { getAccountInfo: (a) => ({ send: async () => ({ value: mints[a] ? acct(mints[a]) : null }) }) };
}
const solDeps = (extra = {}) => ({ rpc: mintRpc({ [CBBTC_MINT]: { decimals: 8, freeze: true }, [BONK_MINT]: { decimals: 5 }, ...extra }) });

const btcAt = (usd, seen = []) => async (asset, opts) => {
  seen.push([asset, opts]);
  assert.equal(asset, "BTC", "the wrapped BTC leg is priced from BTC/USD");
  return { asset, usd, updated_at: "2026-12-20T00:00:00Z", age_s: 40, source: "chainlink:base:btc-test" };
};

// ------------------------------------------------------------------ the pins

test("pins: cbBTC on Base, Arbitrum and Solana, BTCB on BNB Chain; none on Polygon; never WBTC; each with a BTC/USD feed", () => {
  const pinned = Object.fromEntries(chains.chainKeys().map((k) => [k, chains.wrappedBtcsOf(k).map((w) => [w.symbol, w.address ?? w.mint, w.decimals, w.oracle])]));
  assert.deepEqual(pinned, {
    base: [["cbBTC", CBBTC, 8, "BTC"]],
    bnb: [["BTCB", BTCB, 18, "BTC"]],
    arbitrum: [["cbBTC", CBBTC, 8, "BTC"]],
    polygon: [],
    ethereum: [],
    optimism: [],
    solana: [["cbBTC", CBBTC_MINT, 8, "BTC"]],
  });
  for (const k of chains.evmChainKeys()) {
    for (const w of chains.wrappedBtcsOf(k)) assert.equal(w.address, getAddress(w.address), `${k} ${w.symbol} is checksummed`);
    assert.equal(chains.wrappedBtcsOf(k).some((w) => w.symbol === "WBTC"), false, `no WBTC pin on ${k}`);
    // never a major token that skips the chain read
    assert.equal(Object.values(chains.majorTokens(k)).some((t) => chains.isWrappedBtcId(k, t.address)), false);
    const feed = chains.chainlinkFeed(k, "BTC");
    if (chains.wrappedBtcsOf(k).length) assert.ok(feed && Number.isInteger(feed.maxAgeS) && feed.maxAgeS > 0 && feed.tolerancePct === 3, `${k} has a BTC/USD feed`);
  }
  assert.equal(chains.wrappedBtcsOf("solana")[0].program, TOKEN_PROGRAM_ADDRESS);
  assert.equal(chains.oracleChainOf("solana"), "base", "Solana's cbBTC is priced through Base's BTC/USD feed");
  assert.deepEqual(chains.chainlinkFeed("base", "BTC"), { asset: "BTC", address: "0x64c911996D3c6aC71f9b455B1E8E7266BcbD848F", maxAgeS: 7200, tolerancePct: 3 });
  // each pin's sources and read date are written next to it
  const src = readFileSync(new URL("../src/chains.js", import.meta.url), "utf8");
  for (const needle of ["coinbase.com/cbbtc", "bnbchain.org/en/blog/btcb-on-binance-smart-chain-101", "Each pin was read 2026-12-20", "WBTC is deliberately NOT pinned"]) assert.ok(src.includes(needle), needle);
});

test("names: BTC / cbBTC / BTCB (any case) or the address read the pinned token from the chain; another wrapped BTC name is never mapped onto it", async () => {
  for (const name of ["BTC", "btc", "cbBTC", "CBBTC", CBBTC.toLowerCase()]) {
    const t = await evm.resolveBaseToken(name, { chain: "base", c: { pub: basePub() } });
    assert.deepEqual([t.address, t.symbol, t.decimals, t.major, t.wrappedBtc, t.oracle], [CBBTC, "cbBTC", 8, true, true, "BTC"], name);
  }
  const arb = await evm.resolveBaseToken("btc", { chain: "arbitrum", c: { pub: pubWith({ [CBBTC]: { decimals: 8, symbol: "cbBTC" } }) } });
  assert.deepEqual([arb.address, arb.wrappedBtc], [CBBTC, true]);
  const bnb = await evm.resolveBaseToken("BTCB", { chain: "bnb", c: { pub: pubWith({ [BTCB]: { decimals: 18, symbol: "BTCB" } }) } });
  assert.deepEqual([bnb.address, bnb.decimals, bnb.wrappedBtc], [BTCB, 18, true]);
  await assert.rejects(evm.resolveBaseToken("WBTC", { chain: "base", c: { pub: basePub() } }), /on Base the kit's wrapped BTC is cbBTC .*"WBTC" is a different token there/);
  await assert.rejects(evm.resolveBaseToken("cbBTC", { chain: "bnb", c: { pub: basePub() } }), /"CBBTC" is a different token there/);
  // the chain's decimals must be the pin's
  const odd = pubWith({ [CBBTC]: { decimals: 18, symbol: "cbBTC" } });
  assert.deepEqual(await rules(evm.resolveBaseToken("cbBTC", { chain: "base", c: { pub: odd } })), ["wrapped_btc_decimals_mismatch"]);
  // Solana: by name or mint, read from the chain, program and decimals held to the pin
  for (const name of ["BTC", "cbbtc", CBBTC_MINT]) {
    const t = await sol.resolveSolanaToken(name, solDeps());
    assert.deepEqual([t.mint, t.wrapped_btc, t.major, t.decimals], [CBBTC_MINT, "cbBTC", null, 8], name);
  }
  assert.deepEqual(await rules(sol.resolveSolanaToken("cbBTC", solDeps({ [CBBTC_MINT]: { decimals: 6 } }))), ["solana_swap.wrapped_btc_mismatch"]);
  await assert.rejects(sol.resolveSolanaToken("WBTC", solDeps()), /"WBTC" is a different token there/);
});

// ------------------------------------------------------------------ sizing

test("a wrapped BTC swap is sized from BTC/USD (Base, BNB Chain, Solana through Base); no BTC price, no swap", async () => {
  const seen = [];
  const sell = await sizeSwap({ chain: "base", from: "cbBTC", to: "USDC", amount: "0.0005" }, { oraclePrice: btcAt(100_000, seen), baseDeps: { c: { pub: basePub() } } });
  assert.deepEqual([sell.usd, sell.usdBasis, sell.volatile, sell.fromAsset.kind, sell.fromAsset.wrappedBtc, sell.longTail], [50, "oracle", "BTC", "major", true, null]);
  assert.deepEqual(seen.at(-1), ["BTC", { chain: "base" }]);
  const buy = await sizeSwap({ chain: "base", from: "USDC", to: "BTC", amount: "40" }, { oraclePrice: btcAt(100_000), baseDeps: { c: { pub: basePub() } } });
  assert.deepEqual([buy.usd, buy.to, buy.volatile], [40, "cbBTC", "BTC"]);
  const bnb = await sizeSwap({ chain: "bnb", from: "BTCB", to: "USDT", amount: "0.0005" }, { oraclePrice: btcAt(100_000, seen), baseDeps: { c: { pub: pubWith({ [BTCB]: { decimals: 18, symbol: "BTCB" } }) } } });
  assert.deepEqual([bnb.usd, seen.at(-1)], [50, ["BTC", { chain: "bnb" }]]);
  const s = await sizeSwap({ chain: "solana", from: "cbBTC", to: "USDC", amount: "0.0005" }, { oraclePrice: btcAt(100_000, seen), solDeps: solDeps() });
  assert.deepEqual([s.usd, s.from, s.volatile, s.fromAsset.wrappedBtc], [50, "cbBTC", "BTC", true]);
  assert.deepEqual(seen.at(-1), ["BTC", {}], "Solana reads the BTC price through the default chain (Base)");
  // the limits see the dollars: 0.002 cbBTC at $100,000 is $200, over the $100 per-transaction limit
  assert.deepEqual(await rules(sizeSwap({ chain: "base", from: "cbBTC", to: "USDC", amount: "0.002" }, { oraclePrice: btcAt(100_000), baseDeps: { c: { pub: basePub() } } })), ["max_usd_per_tx"]);
  // stale / unreadable feed
  const stale = async () => {
    throw new PriceUnavailable("BTC/USD feed is 9000s old");
  };
  assert.deepEqual(await rules(sizeSwap({ chain: "base", from: "cbBTC", to: "USDC", amount: "0.0005" }, { oraclePrice: stale, baseDeps: { c: { pub: basePub() } } })), ["price_unavailable"]);
  assert.deepEqual(await rules(sizeSwap({ chain: "solana", from: "USDC", to: "cbBTC", amount: "10" }, { oraclePrice: stale, solDeps: solDeps() })), ["price_unavailable"]);
  // between majors one side is still a stable: cbBTC <-> ETH is not supported
  await assert.rejects(sizeSwap({ chain: "base", from: "cbBTC", to: "ETH", amount: "0.0005" }, { oraclePrice: btcAt(100_000), baseDeps: { c: { pub: basePub() } } }), /one side of a swap must be USDC/);
});

test("(b) a wrapped BTC against a long-tail token is refused locally, before Sato Hub is asked (EVM and Solana, both directions)", async () => {
  const noHub = async () => assert.fail("Sato Hub must not be asked");
  for (const [from, to] of [["cbBTC", DEGEN], [DEGEN, "cbBTC"]]) {
    assert.deepEqual(await rules(prepareSwap({ chain: "base", from, to, amount: "0.0001" }, { oraclePrice: btcAt(100_000), baseDeps: { c: { pub: basePub() } }, callTool: noHub })), ["wrapped_btc_with_token"]);
  }
  for (const [from, to] of [["cbBTC", BONK_MINT], [BONK_MINT, "cbBTC"]]) {
    assert.deepEqual(await rules(prepareSwap({ chain: "solana", from, to, amount: "0.0001" }, { oraclePrice: btcAt(100_000), solDeps: solDeps(), callTool: noHub })), ["wrapped_btc_with_token"]);
  }
  // the chain modules refuse it on their own too
  const cb = await evm.resolveBaseToken("cbBTC", { chain: "base", c: { pub: basePub() } });
  const degen = await evm.resolveBaseToken(DEGEN, { chain: "base", c: { pub: basePub() } });
  assert.deepEqual(await rules((async () => evm.parseIntent({ from: cb, to: degen, amount: "0.0001", slippageBps: 50 }))()), ["wrapped_btc_with_token"]);
  assert.deepEqual(await rules(sol.planSolanaSwap({ from: CBBTC_MINT, to: BONK_MINT, amount: "0.0001" }, { ...solDeps(), satoFeeBps: 75, satoFeeTier: "token", agent: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" })), ["solana_swap.wrapped_btc_with_token"]);
});

// ------------------------------------------------------------------ the fee tier and side (EVM)

const SIGNED_NOW = () => ({ kid: "test", signed_at: new Date().toISOString() });
/** A minimal build-tx answer for `intent`; the calldata is not a real route (those refusals are not what these tests read). */
function hubAnswer(intent, { bps, tier, side, chain = "Base", chainId = 8453 }) {
  return {
    mode: "build-tx",
    chain,
    venue: "kyberswap",
    token_in: intent.tokenIn.address,
    token_out: intent.tokenOut.address,
    amount_in: intent.amountIn.toString(),
    amount_out: "1000000",
    tx: { to: chains.evmChain(intent.chain ?? "base").kyber.router, chain_id: chainId, value: "0", data: "0xdeadbeef" },
    simulation: { ok: true },
    sato_fee_bps: bps,
    ...(tier ? { sato_fee_tier: tier } : {}),
    ...(side ? { sato_fee_side: side } : {}),
    sato_fee_recipient: evm.SATO_FEE_RECIPIENT,
    disclosure: "fee sentence",
    meta: { signature: SIGNED_NOW() },
  };
}
const verifyRules = (response, intent) => rules(evm.verifyBaseSwapPlan(response, intent, { verifySignature: async () => true }));
const FEE_RULES = ["fee_tier_mismatch", "fee_tier_missing", "fee_below_tier", "fee_over_major_ceiling", "fee_side_not_major", "fee_disclosure_missing"];
const feeRulesOf = (list) => list.filter((r) => FEE_RULES.includes(r));

test("(a) EVM: cbBTC <-> USDC is the major tier, the fee is on the USDC leg; a 'token' disclosure or a fee in cbBTC is refused", async () => {
  const cb = await evm.resolveBaseToken("cbBTC", { chain: "base", c: { pub: basePub() } });
  const sellBtc = evm.parseIntent({ from: cb, to: "USDC", amount: "0.0005", slippageBps: 50 });
  const buyBtc = evm.parseIntent({ from: "USDC", to: cb, amount: "50", slippageBps: 50 });
  for (const i of [sellBtc, buyBtc]) i.taker = "0x1111111111111111111111111111111111111111";
  assert.deepEqual([evm.tierOf(sellBtc), evm.tierOf(buyBtc)], ["major", "major"]);
  assert.deepEqual([sellBtc.feeSide, buyBtc.feeSide], ["out", "in"], "the fee is on USDC: the output when selling cbBTC, the input when buying it");
  assert.deepEqual([evm.isFeeAsset(cb), evm.isFeeAsset(sellBtc.tokenOut)], [false, true]);
  assert.equal(pairTier("cbBTC", "USDC"), "major");
  // what the updated Sato Hub discloses passes the fee checks
  assert.deepEqual(feeRulesOf(await verifyRules(hubAnswer(sellBtc, { bps: 15, tier: "major", side: "out" }), sellBtc)), []);
  assert.deepEqual(feeRulesOf(await verifyRules(hubAnswer(buyBtc, { bps: 15, tier: "major", side: "in" }), buyBtc)), []);
  // a Sato Hub from before its matching change ("token", 75 bps) is dearer than the kit's reading: refused
  assert.deepEqual(feeRulesOf(await verifyRules(hubAnswer(sellBtc, { bps: 75, tier: "token", side: "out" }), sellBtc)), ["fee_tier_mismatch", "fee_over_major_ceiling"]);
  // the fee taken in cbBTC is refused, whichever way the swap goes
  assert.deepEqual(feeRulesOf(await verifyRules(hubAnswer(sellBtc, { bps: 15, tier: "major", side: "in" }), sellBtc)), ["fee_side_not_major"]);
  assert.deepEqual(feeRulesOf(await verifyRules(hubAnswer(buyBtc, { bps: 15, tier: "major", side: "out" }), buyBtc)), ["fee_side_not_major"]);
});

test("WBTC stays a token (owner ruling 2026-12-20): a WBTC <-> USDC quote disclosed as 'token' at the token rate is accepted (Arbitrum, Polygon)", async () => {
  for (const [chain, address, hubName, chainId] of [["arbitrum", WBTC_ARB, "Arbitrum", 42161], ["polygon", WBTC_POL, "Polygon", 137]]) {
    const w = await evm.resolveBaseToken(address, { chain, c: { pub: pubWith({ [address]: { decimals: 8, symbol: "WBTC" } }) } });
    assert.deepEqual([w.major, w.wrappedBtc ?? false], [false, false], `WBTC on ${chain} is an ordinary token`);
    const sell = evm.parseIntent({ from: w, to: "USDC", amount: "0.001", slippageBps: 50, chain });
    sell.taker = "0x1111111111111111111111111111111111111111";
    assert.deepEqual([evm.tierOf(sell), sell.longTail, sell.feeSide], ["token", "in", "out"]);
    const answer = hubAnswer(sell, { bps: 75, tier: "token", side: "out", chain: hubName, chainId });
    answer.tx.to = chains.evmChain(chain).kyber.router;
    assert.deepEqual(feeRulesOf(await verifyRules(answer, sell)), [], `${chain}: the token tier at 75 bps is accepted`);
    // and the kit never reads it as a major (that would refuse the token disclosure as dearer)
    assert.equal(chains.isWrappedBtcId(chain, address), false);
  }
  assert.equal(feeText(15, "major", "polygon").includes("BTC"), false, "Polygon's major tier names no wrapped BTC");
});

// ------------------------------------------------------------------ the fee tier and side (Solana)

const satoCb = (extra = {}) => ({ mode: "recommend", chain: "Solana", token_in: CBBTC_MINT, token_out: USDC_MINT, amount_in: "50000", venue: "jupiter-aggregator", sato_fee_bps: 15, sato_fee_tier: "major", sato_fee_side: "out", disclosure: "fee", route_id: "rt_cb", ...extra });
const solPrepare = (body) =>
  prepareSwap(
    { chain: "solana", from: "cbBTC", to: "USDC", amount: "0.0005" },
    {
      oraclePrice: btcAt(100_000),
      solDeps: solDeps(),
      callTool: async () => ({ structured: body, isError: false }),
      verifySignature: async () => ({ ok: true }),
      planSolanaSwap: async () => {
        throw new Error("stop here: the disclosure was accepted");
      },
    },
  );

test("(a)+(c) Solana: cbBTC <-> USDC is the major tier with the fee on USDC; a 'token' disclosure or a fee in cbBTC is refused; the fee accounts stay USDC and wSOL", async () => {
  await assert.rejects(solPrepare(satoCb()), /stop here/);
  await assert.rejects(solPrepare(satoCb({ sato_fee_token: USDC_MINT })), /stop here/);
  assert.deepEqual(await rules(solPrepare(satoCb({ sato_fee_bps: 75, sato_fee_tier: "token" }))), ["fee_tier_mismatch", "fee_over_major_ceiling"]);
  assert.deepEqual(await rules(solPrepare(satoCb({ sato_fee_side: "in" }))), ["fee_side_mismatch"]);
  assert.deepEqual(await rules(solPrepare(satoCb({ sato_fee_token: CBBTC_MINT }))), ["fee_side_mismatch"]);
  // (c) the kit's own fee accounts are USDC and wrapped SOL only: never one for cbBTC
  assert.deepEqual(Object.keys(sol.SATO_FEE_ACCOUNTS).sort(), [USDC_MINT, sol.WSOL_MINT].sort());
  // the Solana module itself: the tier is major (a 'token' disclosure refused) and the fee account is the USDC one
  const agent = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
  assert.deepEqual(await rules(sol.planSolanaSwap({ from: CBBTC_MINT, to: "USDC", amount: "0.0005" }, { ...solDeps(), satoFeeBps: 75, satoFeeTier: "token", agent })), ["solana_swap.fee_tier_mismatch", "solana_swap.fee_over_major_ceiling"]);
  const wrongAccount = await sol.planSolanaSwap({ from: CBBTC_MINT, to: "USDC", amount: "0.0005" }, { ...solDeps(), satoFeeBps: 15, satoFeeTier: "major", agent, feeAccount: sol.SATO_FEE_ACCOUNTS[sol.WSOL_MINT] }).then(() => null, (e) => e);
  assert.deepEqual(wrongAccount.refusals.map((r) => r.rule), ["solana_swap.fee_account_unpinned"]);
  assert.match(wrongAccount.refusals[0].message, new RegExp(`the one this kit pins for USDC \\(${sol.SATO_FEE_ACCOUNTS[USDC_MINT]}\\)`));
});

// ------------------------------------------------------------------ the whole prepare step (EVM), with the chain module injected

/** A verified Base plan for cbBTC -> USDC, as evm.planAndVerifyBaseSwap returns it (the fields prepare and its summary read). */
const cbSellPlan = ({ sell, quoted }) => ({
  verified: true,
  venue: "kyberswap",
  route_id: "rt_cb",
  receipt_url: null,
  from: "cbBTC",
  to: "USDC",
  token_in: { symbol: "cbBTC", decimals: 8, native: false },
  token_out: { symbol: "USDC", decimals: 6, native: false },
  amount_in: BigInt(Math.round(sell * 1e8)),
  quoted_out: BigInt(Math.round(quoted * 1e6)),
  min_out: BigInt(Math.round(quoted * 0.99 * 1e6)),
  slippage_bps: 100,
  usd: quoted,
  long_tail: null,
  major_leg: null,
  router: "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5",
  approval: { needed: true, spender: "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5", amount: BigInt(Math.round(sell * 1e8)) },
  fee: { bps: 15, tier: "major", side: "out", recipient: evm.SATO_FEE_RECIPIENT, disclosure: "fee sentence" },
  simulation: { source: "eth_simulateV1", in_delta: -BigInt(Math.round(sell * 1e8)), out_delta: BigInt(Math.round(quoted * 1e6)) },
});

test("EVM prepare: a cbBTC sale is held to the BTC/USD price (3%) and to the limits in dollars; selling all of it is allowed", async () => {
  const deps = (quoted, extra = {}) => ({ oraclePrice: btcAt(100_000), baseDeps: { c: { pub: basePub() } }, planAndVerifyBaseSwap: async () => cbSellPlan({ sell: 0.0005, quoted }), ...extra });
  const near = await prepareSwap({ chain: "base", from: "cbBTC", to: "USDC", amount: "0.0005" }, deps(49.6));
  assert.equal(near.display.usd_held_to_limits, 50, "held to the larger of the BTC-priced amount and what comes back");
  assert.ok(near.display.oracle.deviation_pct < 3);
  assert.equal(near.display.oracle.asset, "BTC");
  // 10% under the BTC price: refused before signing
  assert.deepEqual(await rules(prepareSwap({ chain: "base", from: "cbBTC", to: "USDC", amount: "0.0005" }, deps(45))), ["quote_off_market"]);
  // --amount all sells the whole balance of the wrapped BTC (it is an ERC-20: no gas reserve to keep)
  const all = await sizeSwap({ chain: "base", from: "cbBTC", to: "USDC", amount: "all" }, { oraclePrice: btcAt(100_000), baseDeps: { c: { pub: basePub() } }, tokenBalance: async () => 40_000n });
  assert.deepEqual([all.amount, all.amountIsAll, all.usd], ["0.0004", true, 40]);
});
