// Swaps on Ethereum and Optimism, offline. No route has been recorded on these two chains, so Arbitrum's recorded routes, builds and
// simulations are replayed with its token addresses written as the other chain's. KyberSwap's router and executor are the same pins.
// What this shows is that the kit's own checks run unchanged for the two chains; it does not show what KyberSwap answers there.

import assert from "node:assert/strict";
import test from "node:test";
import { freshHome, raisesInForce } from "./helpers.js";
import { SENDER, fakeChain, load, passes, satoResponseFrom, sealAs, signedLimits, withSigner } from "./swap-evm-helpers.js";

freshHome();
globalThis.fetch = async (url) => assert.fail(`a network request: ${url}`);
const evm = await import("../src/swap/evm.js");
const { encodeFunctionData, erc20Abi } = await import("viem");
const { actions, spentLast24h, unfinishedSpends } = await import("../src/ledger.js");
const { reconcile } = await import("../src/reconcile.js");
await sealAs(SENDER);
const chains = await import("../src/chains.js");
const coverage = await import("../src/coverage/chains.js");
const { Pending, Refused } = await import("../src/errors.js");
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

function rig(key, name, { editResponse, editSim } = {}) {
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
      const sim = moved(key, `${name}-sim`).result;
      editSim?.(sim);
      return evm.verifyBaseSwapPlan(response, intent, { verifySignature: passes, simulate: async () => structuredClone(sim), readAllowance: async () => 0n });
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

test("swaps and bridges are on for Ethereum and Optimism, with the pins of the other EVM chains", () => {
  const base = chains.evmChain("base").kyber;
  for (const key of NEW) {
    assert.equal(coverage.reasonFor(key, "swap"), null, key);
    assert.deepEqual(chains.evmChain(key).kyber, { slug: key, router: base.router, executor: base.executor });
    assert.equal(coverage.reasonFor(key, "bridge_from"), null, key);
    assert.equal(coverage.reasonFor(key, "bridge_to"), null, key);
  }
  assert.equal(chains.evmChain("optimism").stables.USDT.address, "0x01bFF41798a0BcF287b996046Ca68b395DbC1071");
  const entry = chains.evmChain("ethereum");
  // The bridge approves USDC and nothing else: a chain whose USDC needed the zero first could not be a bridge source.
  assert.throws(() => chains.checkEvmEntry("ethereum", { ...entry, stables: { ...entry.stables, USDC: { ...entry.stables.USDC, approveZeroFirst: true } } }), /approve\(0\)/);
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

// ------------------------------------------------------------------ the gas limit of a sale of ETH

for (const key of NEW) {
  test(`${key}: a sale of ETH is signed with the limit our simulation gives, not the node's bare estimate`, async () => {
    const run = async (estimate) => {
      // Shaped like a real sale that ran out of gas: the node's estimate a little under what the simulation used, and the block needed more.
      const r = rig(key, "native-to-stable", { editSim: (sim) => { [sim].flat()[0].calls.at(-1).gasUsed = `0x${(940_000).toString(16)}`; } });
      await (await runSwap(r.req, {}, r.deps)).prepared.execute();
      const plan = r.executed[0];
      assert.equal(plan.approval.needed, false);
      const { c, state } = fakeChain({ address: SENDER, chainKey: key, balance: 10n ** 18n });
      const signed = signedLimits(c, estimate);
      const error = await evm.executeBaseSwap(plan, withSigner({ c, usdNotional: plan.usd })).then(() => null, (e) => e);
      return { signed, state, error };
    };
    const low = await run(900_000n);
    assert.equal(low.error, null, low.error?.stack);
    assert.deepEqual(low.signed.map((t) => t.gas), [1_460_000n]);
    assert.equal(low.state.sent[0].gas, undefined, "the node was still asked: a sale it says would revert must not be signed");
    const high = await run(1_600_000n);
    assert.deepEqual(high.signed.map((t) => t.gas), [1_600_000n], "an estimate above ours is kept");
    const reverts = await run(() => { throw new Error("execution reverted"); });
    assert.match(String(reverts.error?.message), /execution reverted/);
    assert.equal(reverts.signed.length, 0, "nothing was signed");
  });

  test(`${key}: the wallet must cover the limit that is signed: a balance that only covers the node's estimate is refused, and not counted`, async () => {
    const r = rig(key, "native-to-stable");
    await (await runSwap(r.req, {}, r.deps)).prepared.execute();
    const plan = r.executed[0];
    const limit = evm.swapGasLimit(plan);
    const estimate = limit / 2n;
    const price = 1_000_000_000n;
    const run = async (balance) => {
      const { c } = fakeChain({ address: SENDER, chainKey: key, balance });
      const signed = signedLimits(c, estimate);
      const prepare = c.wallet.prepareTransactionRequest;
      c.wallet.prepareTransactionRequest = async (req) => ({ ...(await prepare(req)), maxFeePerGas: price });
      const error = await evm.executeBaseSwap(plan, withSigner({ c, usdNotional: plan.usd })).then(() => null, (e) => e);
      return { signed, error };
    };
    const before = spentLast24h().usd;
    const short = await run(plan.tx.value + limit * price - 1n);
    assert.match(String(short.error?.message), /not enough ETH .*nothing was signed/);
    assert.equal(short.signed.length, 0);
    assert.equal(actions().filter((a) => a.kind === "swap").at(-1).status, "failed");
    assert.equal(spentLast24h().usd, before, "the spend is given back");
    const enough = await run(plan.tx.value + limit * price);
    assert.equal(enough.error, null, enough.error?.stack);
    assert.deepEqual(enough.signed.map((t) => t.gas), [limit]);
  });
}

// ------------------------------------------------------------------ selling Ethereum's USDT

// Arbitrum's recorded USDC -> USDT case, replayed as USDT -> USDC on Ethereum (both have 6 places).
const AMOUNT = 10_000_000n;
const APPROVE = "0x095ea7b3";
const USDT = chains.evmChain("ethereum").stables.USDT.address;
const ROUTER = chains.evmChain("ethereum").kyber.router;
const approveOf = (units) => encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [ROUTER, units] });
function sellUsdt(name) {
  const from = chains.evmChain("arbitrum");
  const to = chains.evmChain("ethereum");
  const pairs = [[from.stables.USDC.address, to.stables.USDT.address], [from.stables.USDT.address, to.stables.USDC.address], [from.wrappedNative.address, to.wrappedNative.address]];
  let text = JSON.stringify(load(`arbitrum/stable-to-stable-${name}`));
  pairs.forEach(([a], i) => { text = text.replace(new RegExp(hexOf(a), "gi"), `__TOKEN${i}__`); });
  pairs.forEach(([, b], i) => { text = text.replaceAll(`__TOKEN${i}__`, hexOf(b)); });
  return JSON.parse(text);
}

/** The checked plan of a USDT sale with `allowance` already approved to the router, and what the simulation was asked. */
async function planSale(allowance) {
  const intent = evm.parseIntent({ from: "USDT", to: "USDC", amount: "10", slippageBps: 50, chain: "ethereum" });
  intent.taker = SENDER;
  const response = satoResponseFrom(sellUsdt("route"), sellUsdt("build"), { hubName: "Ethereum", chainId: 1, feeBps: 3, feeTier: "stable", feeSide: "in" });
  const asked = [];
  const simulate = async (request) => {
    asked.push(request);
    const result = structuredClone(sellUsdt("sim").result);
    // The recording holds the approval and the swap: an approval of 0 in front of them succeeds like the approval does.
    if (allowance > 0n && allowance < AMOUNT) {
      const first = [result].flat()[0];
      first.calls.unshift({ ...structuredClone(first.calls[0]), logs: [] });
    }
    return result;
  };
  const plan = await evm.verifyBaseSwapPlan(response, intent, { verifySignature: passes, simulate, readAllowance: async () => allowance });
  return { plan, asked };
}

const world = (allowance, receipts = []) => fakeChain({ address: SENDER, chainKey: "ethereum", allowance, receipts, balance: 10n ** 18n });
// The router takes exactly what was approved, so nothing is left to reset after the swap.
const SPENT = { status: "success", spends: AMOUNT };
const execute = (plan, { c }) => evm.executeBaseSwap(plan, withSigner({ c, usdNotional: plan.usd }));
const sent = (state) => state.sent.map((t) => [t.to.toLowerCase() === USDT.toLowerCase() ? (t.data.startsWith(APPROVE) ? t.data : "other") : t.to.toLowerCase(), t.nonce, t.gas]);
const lastSwap = () => actions().filter((a) => a.kind === "swap").at(-1);
const rejected = async (p) => p.then(() => assert.fail("expected a failure"), (e) => e);

test("selling Ethereum's USDT with nothing approved: one approval of exactly the amount, then the swap", async () => {
  const { plan } = await planSale(0n);
  assert.equal(plan.approval.needed, true);
  assert.equal(plan.approval.zero_first, undefined);
  assert.equal(evm.summarizeBaseSwapPlan(plan).approval.zero_first, undefined);
  const w = world(0n, ["success", SPENT]);
  const out = await execute(plan, w);
  assert.equal(w.state.sent.length, 2);
  assert.equal(w.state.sent[0].data, approveOf(AMOUNT));
  assert.equal(out.approve_zero_tx, undefined);
  assert.ok(out.tx && out.approve_tx);
});

test("selling Ethereum's USDT with an older approval open: it is set to 0 first, both simulated and shown, then the swap", async () => {
  const { plan, asked } = await planSale(5n);
  assert.equal(plan.approval.zero_first, true);
  const shown = evm.summarizeBaseSwapPlan(plan).approval;
  assert.equal(shown.zero_first, true);
  assert.equal(shown.open_allowance, "0.000005");
  const calls = asked[0].calls ?? asked[0];
  const text = JSON.stringify(calls, (_k, v) => (typeof v === "bigint" ? v.toString() : v)).toLowerCase();
  assert.ok(text.indexOf(approveOf(0n).toLowerCase()) >= 0 && text.indexOf(approveOf(0n).toLowerCase()) < text.indexOf(approveOf(AMOUNT).toLowerCase()), "the simulation runs the approval of 0 first");
  const w = world(5n, ["success", "success", SPENT]);
  const out = await execute(plan, w);
  assert.equal(w.state.sent.length, 3);
  assert.deepEqual([w.state.sent[0].data, w.state.sent[1].data], [approveOf(0n), approveOf(AMOUNT)]);
  // The second approval does not wait on a node that has seen the first: the next nonce, and no estimate.
  assert.equal(w.state.sent[1].nonce, w.state.sent[0].nonce === undefined ? w.state.sent[1].nonce : w.state.sent[0].nonce + 1);
  assert.ok(Number.isInteger(w.state.sent[1].nonce) && w.state.sent[1].gas > 0n);
  assert.ok(out.approve_zero_tx && out.approve_tx && out.approve_zero_tx !== out.approve_tx);
  assert.equal(lastSwap().status, "confirmed");
});

test("the approval of 0 lands and the approval after it reverts: it says what changed, and the next run approves from 0", async () => {
  const { plan } = await planSale(5n);
  const w = world(5n, ["success", "revert"]);
  const err = await rejected(execute(plan, w));
  assert.equal(w.state.sent.length, 2, "no swap was signed");
  assert.equal(w.state.allowance, 0n);
  assert.match(err.message, /approval that was open to the router was set to 0 first/);
  assert.match(err.message, /run the same swap again/);
  assert.equal(err.signed.rest, "The swap was not signed.");
  assert.equal(lastSwap().status, "failed");
  const again = await planSale(w.state.allowance);
  const next = world(w.state.allowance, ["success", SPENT]);
  await execute(again.plan, next);
  assert.deepEqual([next.state.sent.length, next.state.sent[0].data], [2, approveOf(AMOUNT)]);
});

test("the second approval has no outcome yet: it stays counted, and `reconcile` reads that approval, not the approval of 0", async () => {
  const { plan } = await planSale(5n);
  const w = world(5n, ["success", "nonce"]);
  const err = await rejected(execute(plan, w));
  assert.ok(err instanceof Pending, err.stack);
  assert.match(err.message, /set to 0 first/);
  assert.match(err.message, /The approval may still land/);
  const row = lastSwap();
  assert.equal(row.status, "approval_signed");
  const spend = (await reconcile({ evm: () => w.c.pub })).spends.find((s) => s.id === row.id);
  assert.doesNotMatch(JSON.stringify(spend), /more than one transaction/);
});

test("the approval of 0 has no outcome yet: nothing else is signed", async () => {
  const { plan } = await planSale(5n);
  const w = world(5n, ["nonce"]);
  const err = await rejected(execute(plan, w));
  assert.ok(err instanceof Pending, err.stack);
  assert.match(err.message, /sets the open USDT approval to 0, not the swap, which was not signed/);
  assert.equal(w.state.sent.length, 1);
  assert.equal(lastSwap().status, "approval_signed");
});

test("with a network fee cap set, the approval of 0 sent first is held to it: nothing is signed", async () => {
  const { plan } = await planSale(5n);
  setPolicy({ maxGasUsdPerTx: "0.000001" });
  try {
    const w = world(5n, ["success", "success", SPENT]);
    const err = await rejected(execute(plan, w));
    assert.ok(err instanceof Refused, err.stack);
    assert.deepEqual(err.refusals.map((r) => r.rule), ["max_gas_usd_per_tx"]);
    assert.equal(w.state.hashes.length, 0, "nothing was broadcast");
    assert.equal(w.state.allowance, 5n);
    assert.equal(lastSwap().status, "failed");
  } finally {
    setPolicy({ maxGasUsdPerTx: "none" });
  }
});

test("Ethereum's USDT is sized like any other stable, and `sato-agent chains` carries no note about it", async () => {
  for (const key of NEW) {
    const sized = await sizeSwap({ chain: key, from: "USDT", to: "USDC", amount: "5", slippageBps: 50 }, {});
    assert.equal(sized.usd, 5, key);
  }
  const text = coverage.chainLines().join("\n");
  assert.doesNotMatch(text, /note: swapping from/);
  assert.doesNotMatch(text, /no swap:/);
});

// Keep this last: the swap it starts is never finished, as a killed process would leave it.
test("a process that dies after only the approval of 0 landed: `reconcile` holds the swap and it stays counted", async () => {
  const { plan } = await planSale(5n);
  const w = world(5n, ["success"]);
  let waiting;
  const reached = new Promise((r) => (waiting = r));
  w.c.pub.waitForTransactionReceipt = () => (waiting(), new Promise(() => {}));
  execute(plan, w).catch(() => {});
  await reached;
  const row = lastSwap();
  assert.equal(row.status, "approval_signed");
  assert.ok(row.approve_zero_tx && !row.approve_tx);
  const spend = (await reconcile({ evm: () => w.c.pub })).spends.find((s) => s.id === row.id);
  assert.match(JSON.stringify(spend), /the token approval went through, and no transaction was recorded after it/);
  assert.ok(unfinishedSpends().some((s) => s.id === row.id), "still open");
  const counted = spentLast24h(Date.now() + 3 * 86_400_000);
  assert.ok(counted.older_unfinished_usd >= 10 && counted.older_unfinished_swaps >= 1, JSON.stringify(counted));
});
