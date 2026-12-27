// Swaps on Ethereum and Optimism, offline. No route has been recorded on these two chains, so Arbitrum's recorded routes, builds and
// simulations are replayed with its token addresses written as the other chain's. KyberSwap's router and executor are the same pins.
// What this shows is that the kit's own checks run unchanged for the two chains; it does not show what KyberSwap answers there.

import assert from "node:assert/strict";
import test from "node:test";
import { freshHome, raisesInForce } from "./helpers.js";
import { SENDER, load, passes, satoResponseFrom } from "./swap-evm-helpers.js";

freshHome();
globalThis.fetch = async (url) => assert.fail(`a network request: ${url}`);
const evm = await import("../src/swap/evm.js");
const chains = await import("../src/chains.js");
const coverage = await import("../src/coverage/chains.js");
const { Refused } = await import("../src/errors.js");
const { setPolicy: setPolicyAt } = await import("../src/policy.js");
const { prepareSwap, runSwap, sizeSwap } = await import("../src/swap/run.js");

const setPolicy = raisesInForce(setPolicyAt);
setPolicy({ chains: "base,arbitrum,ethereum,optimism", swaps: "on", perTx: "500", perDay: "100000", swapSlippageBps: "500", maxTradesPerDay: "none", approval: "auto" });

const NEW = ["ethereum", "optimism"];
const CASES = {
  "native-to-stable": { from: "ETH", to: "USDC", amount: "0.005", bps: 15, tier: "major", side: "in" },
  "stable-to-native": { from: "USDC", to: "ETH", amount: "10", bps: 15, tier: "major", side: "in" },
  "stable-to-stable": { from: "USDC", to: "USDT", amount: "10", bps: 3, tier: "stable", side: "in" },
};

const hexOf = (a) => a.slice(2).toLowerCase();
/** A recorded Arbitrum answer with its USDC, USDT and WETH addresses written as `key`'s. */
function moved(key, name) {
  const from = chains.evmChain("arbitrum");
  const to = chains.evmChain(key);
  let text = JSON.stringify(load(`arbitrum/${name}`));
  for (const [a, b] of [[from.stables.USDC.address, to.stables.USDC.address], [from.stables.USDT.address, to.stables.USDT.address], [from.wrappedNative.address, to.wrappedNative.address]]) {
    text = text.replace(new RegExp(hexOf(a), "gi"), hexOf(b));
  }
  return JSON.parse(text);
}

/** The ETH price the recorded native route implies, so the independent check agrees with the quote. */
function ethUsd() {
  const r = load("arbitrum/native-to-stable-route").data.routeSummary;
  return Number(BigInt(r.amountOut)) / 1e6 / (Number(BigInt(r.amountIn)) / 1e18);
}

function rig(key, name, { editResponse } = {}) {
  const meta = CASES[name];
  const c = chains.evmChain(key);
  const executed = [];
  const deps = {
    oraclePrice: async (asset) => ({ asset, usd: ethUsd(), updated_at: new Date().toISOString(), age_s: 30, source: `chainlink:${key}:test` }),
    publicQuote: async () => null,
    planAndVerifyBaseSwap: async (args) => {
      const intent = evm.parseIntent({ from: args.from, to: args.to, amount: args.amount, slippageBps: args.slippageBps, chain: key });
      intent.taker = SENDER;
      const response = satoResponseFrom(moved(key, `${name}-route`), moved(key, `${name}-build`), { hubName: c.hubName, chainId: c.chainId, feeBps: meta.bps, feeTier: meta.tier, feeSide: meta.side });
      editResponse?.(response);
      return evm.verifyBaseSwapPlan(response, intent, { verifySignature: passes, simulate: async () => structuredClone(moved(key, `${name}-sim`).result), readAllowance: async () => 0n });
    },
    executeBaseSwap: async (plan) => (executed.push(plan), { tx: "0xabc", explorer: `${c.explorer.url}/tx/0xabc` }),
  };
  return { deps, executed, req: { chain: key, from: meta.from, to: meta.to, amount: meta.amount, slippageBps: 50 } };
}

const rules = async (p) => {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof Refused, `expected Refused, got ${e?.stack}`);
    return e.refusals.map((r) => r.rule);
  }
  assert.fail("expected a refusal");
};

test("swaps are on for Ethereum and Optimism, with the pins of the other EVM chains; bridging from them stays off", () => {
  const base = chains.evmChain("base").kyber;
  for (const key of NEW) {
    assert.equal(coverage.reasonFor(key, "swap"), null, key);
    assert.deepEqual(chains.evmChain(key).kyber, { slug: key, router: base.router, executor: base.executor });
    assert.ok(coverage.reasonFor(key, "bridge_from") && coverage.reasonFor(key, "bridge_to"), key);
  }
  assert.equal(chains.evmChain("optimism").stables.USDT.address, "0x01bFF41798a0BcF287b996046Ca68b395DbC1071");
  const entry = chains.evmChain("ethereum");
  assert.throws(() => chains.checkEvmEntry("ethereum", { ...entry, absent: { erc8004Registry: entry.absent.erc8004Registry }, debridgeChainId: 1, dln: { source: chains.evmChain("base").dln.source, sourceSupported: true } }), /approve\(0\)/);
});

for (const key of NEW) {
  for (const name of Object.keys(CASES)) {
    test(`${key} ${name}: sized, verified, simulated and executed like Arbitrum's`, async () => {
      const r = rig(key, name);
      const shown = (await prepareSwap(r.req, r.deps)).display;
      assert.equal(shown.chain, key);
      const out = await runSwap(r.req, {}, r.deps);
      assert.deepEqual(out.confirm, []);
      await out.prepared.execute();
      assert.equal(r.executed.length, 1);
      const plan = r.executed[0];
      assert.equal(plan.tx.to.toLowerCase(), chains.evmChain(key).kyber.router.toLowerCase());
    });
  }

  test(`${key}: an answer that names another router, or is for another chain, is refused and nothing is executed`, async () => {
    const router = rig(key, "stable-to-stable", { editResponse: (res) => { res.tx.to = `0x${"9".repeat(40)}`; } });
    assert.ok((await rules(runSwap(router.req, {}, router.deps))).includes("router_not_pinned"));
    const other = rig(key, "stable-to-stable", { editResponse: (res) => { res.chain = "Arbitrum"; } });
    assert.ok((await rules(runSwap(other.req, {}, other.deps))).includes(`chain_not_${key}`));
    assert.equal(router.executed.length + other.executed.length, 0);
  });
}

test("Ethereum's USDT is not sold, by name or by address, before anything is priced or Sato Hub is asked", async () => {
  const deps = { oraclePrice: async () => assert.fail("priced"), planAndVerifyBaseSwap: async () => assert.fail("asked") };
  for (const from of ["USDT", chains.evmChain("ethereum").stables.USDT.address]) {
    assert.deepEqual(await rules(sizeSwap({ chain: "ethereum", from, to: "USDC", amount: "5", slippageBps: 50 }, deps)), ["sold_token_needs_zero_approval"]);
  }
  // Optimism's USDT is USDT0, which approves like any other token.
  const sized = await sizeSwap({ chain: "optimism", from: "USDT", to: "USDC", amount: "5", slippageBps: 50 }, {});
  assert.equal(sized.usd, 5);
});

test("`sato-agent chains` says swaps are on, and that USDT is not the sold side on Ethereum", () => {
  const text = coverage.chainLines().join("\n");
  assert.match(text, /note: swapping from USDT on Ethereum is not supported yet; swapping into USDT and sending it are/);
  assert.equal(text.match(/note: swapping from/g).length, 1);
  assert.doesNotMatch(text, /no swap:/);
});
