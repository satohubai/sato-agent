// `send --asset` on the EVM chains, offline: the native coin, a stablecoin, a priced-by-oracle wrapped coin and an ordinary token with
// no price, the amount `all` and its gas reserve, the simulation's view of what the recipient gets, and the limits across all of them.
// The chain is a stand-in (test/swap-evm-helpers.js fakeChain) with the reads a send makes added; the simulation is injected.

import assert from "node:assert/strict";
import test from "node:test";
import { decodeFunctionData, erc20Abi } from "viem";
import { freshHome, raisesInForce } from "./helpers.js";
import { fakeChain, topicAddr, transferLog } from "./swap-evm-helpers.js";

freshHome();
const { initWallet, addresses } = await import("../src/wallet.js");
const { setPolicy: setPolicyAt } = await import("../src/policy.js");
const setPolicy = raisesInForce(setPolicyAt);
const { Pending, Refused } = await import("../src/errors.js");
const { actions, entries, spentLast24h } = await import("../src/ledger.js");
const { evmChain, NATIVE_PLACEHOLDER } = await import("../src/chains.js");
const { PriceUnavailable } = await import("../src/price.js");
const { SATO_FEE_RECIPIENT } = await import("../src/swap/evm.js");
const send = await import("../src/send/index.js");

initWallet();
const me = addresses().base;
const TO = "0x1111111111111111111111111111111111111111";
const PEPE = "0x6982508145454Ce325dDbE47a25d4ec3d2311933";
// No dollar cap unless a test sets one: several sends here are worth thousands of dollars.
setPolicy({ chains: "arbitrum,base,bnb,polygon,solana", perTx: "none", perDay: "none" });

// No test here may ask a venue for a quote: a send has no price lookup but the Chainlink read, which is injected.
globalThis.fetch = async (url) => assert.fail(`a send made a network request: ${url}`);

const wei = (n) => BigInt(Math.round(n * 1e6)) * 10n ** 12n;
const hex = (n) => `0x${BigInt(n).toString(16).padStart(64, "0")}`;
const oracle = (usd = 3000) => async (asset, { chain }) => ({ asset, usd, age_s: 12, source: `chainlink:${chain}:test`, updated_at: "2026-10-12T00:00:00.000Z" });

/**
 * A client for a send. `native`: the wallet's coin balance; `tokens`: { address: { balance, decimals, symbol, name } }; `code`: the
 * recipient has contract code. The gas fee the node quotes is `fee`.
 */
function world({ chainKey = "base", native = 10n ** 18n, tokens = {}, code = "0x", fee = 2_000_000_000n, receipts } = {}) {
  const { c, state } = fakeChain({ address: me, chainKey, receipts, real: true });
  const info = Object.fromEntries(Object.entries(tokens).map(([a, t]) => [a.toLowerCase(), t]));
  c.pub.getBalance = async () => native;
  c.pub.getCode = async ({ address }) => (info[address.toLowerCase()] ? "0x6080" : code);
  c.pub.estimateFeesPerGas = async () => ({ maxFeePerGas: fee, maxPriorityFeePerGas: 1n });
  c.pub.readContract = async ({ address, functionName, args }) => {
    const t = info[address.toLowerCase()];
    if (!t) throw new Error("no such token");
    if (functionName === "balanceOf") return t.balance;
    if (functionName === "decimals") return t.decimals ?? 18;
    if (functionName === "symbol") return t.symbol ?? "TKN";
    if (functionName === "name") return t.name ?? "Token";
    throw new Error(`unexpected ${functionName} ${args}`);
  };
  return { c, state };
}

/** A simulate() for a send: a native transfer (one call), or a token transfer bracketed by balance reads (five). */
function simulation({ native, units, got = units, senderLoses = units, gasUsed = 21_000n, revert, noTrace } = {}) {
  const seen = [];
  const fn = async (req) => {
    seen.push(req);
    if (native) {
      return [{ calls: [revert ? { status: "0x0", returnData: "0x", gasUsed: hex(gasUsed), error: { message: revert }, logs: [] } : { status: "0x1", returnData: "0x", gasUsed: hex(gasUsed), logs: noTrace ? [] : [transferLog(NATIVE_PLACEHOLDER, me, req.calls[0].to, got)] }] }];
    }
    const ok = (data) => ({ status: "0x1", returnData: hex(data), gasUsed: "0x5208", logs: [] });
    return [{ calls: [ok(1000n * units), ok(0n), revert ? { status: "0x0", returnData: "0x", gasUsed: hex(gasUsed), error: { message: revert }, logs: [] } : { status: "0x1", returnData: "0x", gasUsed: hex(gasUsed), logs: [] }, ok(1000n * units - senderLoses), ok(got)] }];
  };
  fn.seen = seen;
  return fn;
}

const rule = async (p) => {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof Refused, `expected a refusal, got ${e?.stack}`);
    return e.refusals[0].rule;
  }
  assert.fail("expected a refusal");
};

const run = async (req, w, extra = {}) => {
  const deps = { c: w.c, oraclePrice: oracle(), maxFeePerGas: undefined, ...extra };
  const plan = await send.planSend({ chain: req.chain ?? "base", to: TO, ...req }, deps);
  return { plan, deps };
};
const lastRow = () => actions().filter((a) => a.kind === "send").at(-1);

// SATO_AGENT_AUTHORITY=on holds a token with no price to a limit in its own units (or the owner's approval of that one send).
const AUTHORITY_ON = process.env.SATO_AGENT_AUTHORITY === "on";
const capPepe = (t, chains) => {
  setPolicy({ unitCaps: chains.map((c) => `${c}:${PEPE}:none:${"1".padEnd(34, "0")}`) });
  t.after(() => setPolicy({ unitCaps: ["none"] }));
};
/** Under `on`: the send is first refused `no_price` with nothing sent, then the owner's standing cap is set for the rest of the test. */
async function capUnpriced(t, chains, attempt, w) {
  if (!AUTHORITY_ON) return;
  const before = w.state.sent.length;
  assert.equal(await rule(attempt()), "no_price");
  assert.equal(w.state.sent.length, before, "nothing was sent");
  capPepe(t, chains);
}

test("the owner's stop, at every moment of a send of the native coin and of a token (Base, Polygon)", async (t) => {
  if (AUTHORITY_ON) capPepe(t, ["polygon"]);
  const { signedFirst, sweep, stoppedThenResumed, counted } = await import("./stop-helpers.js");
  const cases = [
    { req: { amount: "0.001", asset: "ETH" }, w: {}, sim: { native: true, units: wei(0.001) } },
    { req: { amount: "5", asset: PEPE, chain: "polygon" }, w: { chainKey: "polygon", tokens: { [PEPE]: { balance: wei(50), decimals: 18 } } }, sim: { units: wei(5) } },
  ];
  for (const { req, w: opts, sim } of cases) {
    // The plan is made (previewed) first, so every stop here comes after a preview.
    const world_ = async () => {
      const w = world(opts);
      const { plan, deps } = await run(req, w, { simulate: simulation(sim) });
      return { run: () => send.executeSend(plan, deps), ...counted(w.c, w.state) };
    };
    const { list, runs } = await sweep(world_);
    // Under `on` the authority is one more place the stop is read: after the signature and before anything leaves.
    const expected = AUTHORITY_ON ? ["refused 0/0", "refused 0/0", "refused 0/0", "refused 1/0", "pending 1/0", "ok 1/1"] : ["refused 0/0", "refused 0/0", "pending 1/0", "ok 1/1"];
    assert.deepEqual(list, expected, JSON.stringify(req));
    if (AUTHORITY_ON) assert.equal(runs[3].counted, 0, "signed, then refused at dispatch: nothing left the process, so nothing stays counted");
    assert.match(runs.at(-2).err.message, /was signed, and the kit was stopped before it was sent\. It was not sent\./);
    await stoppedThenResumed(world_);
    await signedFirst(world_);
  }
});

// ------------------------------------------------------------------ native coin

test("native ETH: priced from the Chainlink feed, sent as a plain value transfer, recorded with symbol, USD and no address", async () => {
  const w = world();
  const sim = simulation({ native: true, units: wei(0.001) });
  const { plan, deps } = await run({ amount: "0.001", asset: "ETH" }, w, { simulate: sim });
  assert.equal(plan.asset.kind, "native");
  assert.equal(plan.usd, 3);
  assert.equal(plan.unpriced, false);
  assert.equal(plan.units, wei(0.001));
  assert.equal(sim.seen[0].calls[0].value, wei(0.001), "the simulated call carries the value");
  const r = await send.executeSend(plan, deps);
  assert.match(r.explorer, /^https:\/\/basescan\.org\/tx\/0x/);
  assert.equal(w.state.sent.length, 1);
  assert.deepEqual([w.state.sent[0].to, w.state.sent[0].value, w.state.sent[0].gas], [TO, wei(0.001), 21_000n]);
  const row = lastRow();
  assert.deepEqual([row.chain, row.asset, row.asset_address, row.amount, row.usd, row.status, row.unpriced], ["base", "ETH", undefined, "0.001", 3, "confirmed", undefined]);
  assert.equal(entries().filter((e) => e.kind === "send" && e.status === "submitted").at(-1).asset_address, null, "the ledger line says null: there is no contract");
  assert.equal(row.explorer, r.explorer);
});

test("native: no Chainlink price means an unpriced send, never a made-up figure; an unreadable fee means no send", async () => {
  const w = world();
  const down = async () => {
    throw new PriceUnavailable("the ETH/USD feed is stale");
  };
  const plan = await send.planSend({ chain: "base", to: TO, amount: "0.001", asset: "ETH" }, { c: w.c, oraclePrice: down, simulate: simulation({ native: true, units: wei(0.001) }) });
  assert.deepEqual([plan.usd, plan.unpriced, plan.valuation.basis, plan.warnings], [null, true, "none", []], "no limit in dollars is set here, so nothing is flagged");
  // Anything but "no price" is still an error: the kit does not guess what went wrong.
  const broken = async () => {
    throw new TypeError("a bug");
  };
  await assert.rejects(send.planSend({ chain: "base", to: TO, amount: "0.001", asset: "ETH" }, { c: w.c, oraclePrice: broken, simulate: simulation({ native: true, units: wei(0.001) }) }), /a bug/);
  const noFee = world();
  noFee.c.pub.estimateFeesPerGas = async () => {
    throw new Error("down");
  };
  noFee.c.pub.getGasPrice = async () => {
    throw new Error("down");
  };
  assert.equal(await rule(send.planSend({ chain: "base", to: TO, amount: "0.001", asset: "ETH" }, { c: noFee.c, oraclePrice: oracle(), simulate: simulation({ native: true, units: wei(0.001) }) })), "gas_price_unavailable");
});

test("native --amount all keeps a gas reserve (21,000 gas at the quoted fee, twice over, plus Base's data-fee pad), says what stays, and sends the rest", async () => {
  const balance = 10n ** 18n;
  const w = world({ native: balance, fee: 2_000_000_000n });
  const pad = evmChain("base").sendReserve.l1DataWei;
  assert.equal(pad, 50_000_000_000_000n, "Base is an OP-stack chain: the data fee its node adds is covered");
  const reserve = 21_000n * 2_000_000_000n * 2n + pad;
  const sim = simulation({ native: true, units: balance - reserve });
  const { plan, deps } = await run({ amount: "all", asset: "ETH" }, w, { simulate: sim });
  assert.equal(plan.units, balance - reserve);
  assert.equal(plan.stays.wei, reserve);
  assert.equal(sim.seen[0].calls[0].gas, 21_000n, "the simulated gas fits what all kept");
  assert.match(plan.notes.join("\n"), /Sending everything except 0\.000134 ETH, which stays in the wallet for gas\./);
  assert.equal(send.sendIntent(plan).amount, "all", "a native all is bound as all: the gas it keeps moves with the fee");
  await send.executeSend(plan, deps);
  assert.equal(w.state.sent[0].value, balance - reserve);
});

test("native --amount all: a recipient with code reserves for 150,000 gas; nothing left after the reserve is refused", async () => {
  const w = world({ native: 10n ** 18n, code: "0x6080", fee: 2_000_000_000n });
  const reserve = 150_000n * 2_000_000_000n * 2n + evmChain("base").sendReserve.l1DataWei;
  const { plan } = await run({ amount: "all", asset: "ETH" }, w, { simulate: simulation({ native: true, units: 10n ** 18n - reserve, gasUsed: 30_000n }) });
  assert.equal(plan.stays.wei, reserve);
  const poor = world({ native: 1000n });
  assert.equal(await rule(send.planSend({ chain: "base", to: TO, amount: "all", asset: "ETH" }, { c: poor.c, oraclePrice: oracle(), simulate: simulation({ native: true, units: 1n }) })), "nothing_to_send");
});

test("native --amount all on Arbitrum adds the registry's data-cost pad and signs with at least the node's own estimate", async () => {
  const w = world({ chainKey: "arbitrum", native: 10n ** 18n, fee: 20_000_000n, receipts: undefined });
  w.c.pub.estimateGas = async () => 60_000n;
  const pad = evmChain("arbitrum").sendReserve.l1DataWei;
  assert.equal(pad, 50_000_000_000_000n);
  const reserve = 60_000n * 20_000_000n * 2n + pad;
  const { plan, deps } = await run({ chain: "arbitrum", amount: "all", asset: "ETH" }, w, { simulate: simulation({ native: true, units: 10n ** 18n - reserve }) });
  assert.equal(plan.stays.wei, reserve);
  assert.equal(plan.gas.limit, 60_000n, "the node's estimate covers the cost of posting the data");
  await send.executeSend(plan, deps);
  assert.equal(w.state.sent[0].gas, 60_000n);
});

test("native: more than the wallet holds, or an amount with no room for its gas, is refused with a plain rule", async () => {
  const w = world({ native: wei(0.001) });
  assert.equal(await rule(send.planSend({ chain: "base", to: TO, amount: "0.002", asset: "ETH" }, { c: w.c, oraclePrice: oracle(), simulate: simulation({ native: true, units: wei(0.002) }) })), "insufficient_balance");
  assert.equal(await rule(send.planSend({ chain: "base", to: TO, amount: "0.001", asset: "ETH" }, { c: w.c, oraclePrice: oracle(), simulate: simulation({ native: true, units: wei(0.001) }) })), "not_enough_eth");
});

test("native on BNB Chain and Polygon: the chain's own coin and feed; a revert in the simulation is refused", async () => {
  for (const [chain, coin] of [["bnb", "BNB"], ["polygon", "POL"]]) {
    const w = world({ chainKey: chain });
    const { plan } = await run({ chain, amount: "0.01", asset: coin.toLowerCase() }, w, { simulate: simulation({ native: true, units: wei(0.01) }) });
    assert.deepEqual([plan.asset.symbol, plan.asset.kind, plan.valuation.oracle.asset], [coin, "native", coin]);
  }
  const w = world();
  assert.equal(await rule(send.planSend({ chain: "base", to: TO, amount: "0.001", asset: "ETH" }, { c: w.c, oraclePrice: oracle(), simulate: simulation({ native: true, units: wei(0.001), revert: "recipient rejects ETH" }) })), "send_would_fail");
});

// ------------------------------------------------------------------ stablecoins and the wrapped coin

test("a stablecoin by symbol counts 1:1, decimals-aware: BNB Chain's USDC has 18 decimals", async () => {
  const usdc = evmChain("bnb").stables.USDC.address;
  const w = world({ chainKey: "bnb", tokens: { [usdc]: { balance: 50n * 10n ** 18n } } });
  const units = 2_500_000_000_000_000_000n;
  const sim = simulation({ units });
  const { plan, deps } = await run({ chain: "bnb", amount: "2.5", asset: "USDC" }, w, { simulate: sim });
  assert.deepEqual([plan.asset.kind, plan.usd, plan.unpriced, plan.units], ["stable", 2.5, false, units]);
  await send.executeSend(plan, deps);
  const call = decodeFunctionData({ abi: erc20Abi, data: w.state.sent[0].data });
  assert.deepEqual([w.state.sent[0].to.toLowerCase(), call.functionName, call.args[0].toLowerCase(), call.args[1]], [usdc.toLowerCase(), "transfer", TO, units]);
  assert.equal(lastRow().asset_address, usdc);
});

test("no --asset and --amount all: the chain's default stable, the whole balance; a token sent in full needs no gas reserve", async () => {
  const usdt = evmChain("bnb").stables.USDT.address;
  const w = world({ chainKey: "bnb", tokens: { [usdt]: { balance: 4_200_000_000_000_000_000n } } });
  const { plan } = await run({ chain: "bnb", amount: "all" }, w, { simulate: simulation({ units: 4_200_000_000_000_000_000n }) });
  assert.deepEqual([plan.asset.symbol, plan.amountText, plan.usd, plan.stays], ["USDT", "4.2", 4.2, null]);
  assert.equal(send.sendIntent(plan).amount, "4.2", "a token is bound by its exact amount");
});

test("WETH is a token with a price: Chainlink ETH/USD, 18 decimals", async () => {
  const weth = evmChain("base").wrappedNative.address;
  const w = world({ tokens: { [weth]: { balance: 10n ** 18n } } });
  const { plan } = await run({ amount: "0.001", asset: "WETH" }, w, { simulate: simulation({ units: wei(0.001) }) });
  assert.deepEqual([plan.asset.kind, plan.usd, plan.unpriced], ["wrapped", 3, false]);
});

// ------------------------------------------------------------------ any other token: no price, still sent

test("an ordinary token by address: read from the chain, shown with symbol AND short address, counts $0, recorded unpriced, never quoted", async (t) => {
  const w = world({ tokens: { [PEPE]: { balance: 5_000_000n * 10n ** 18n, symbol: "PEPE", name: "Pepe" } } });
  const units = 1000n * 10n ** 18n;
  const { plan, deps } = await run({ amount: "1000", asset: PEPE }, w, { simulate: simulation({ units }) });
  assert.deepEqual([plan.asset.kind, plan.asset.label, plan.usd, plan.unpriced], ["token", "PEPE 0x6982…1933", null, true]);
  const lines = send.sendLines(plan);
  assert.match(lines.join("\n"), /Send 1000 PEPE 0x6982…1933 on base to 0x1111/);
  assert.ok(lines.includes("  Not counted against your USD limits (no price)."));
  assert.ok(lines.includes("  No Sato Hub fee; network gas only."));
  const before = spentLast24h().usd;
  await capUnpriced(t, ["base"], () => send.executeSend(plan, deps), w);
  const r = await send.executeSend(plan, deps);
  assert.match(r.tx, /^0x/);
  const row = lastRow();
  assert.deepEqual([row.asset, row.asset_address, row.amount, row.usd, row.unpriced, row.status], ["PEPE 0x6982…1933", PEPE, "1000", null, true, "confirmed"]);
  assert.equal(entries().filter((e) => e.kind === "send" && e.status === "submitted").at(-1).usd, null, "the ledger line says usd: null");
  assert.equal(spentLast24h().usd, before, "it counts $0 against the 24 hours");
});

test("an unpriced token follows the normal limits: the chain and the allowlist still apply, the dollar caps never refuse it, and no approval is forced", async (t) => {
  const w = world({ tokens: { [PEPE]: { balance: 5_000_000n * 10n ** 18n, symbol: "PEPE" } } });
  const { plan, deps } = await run({ amount: "4000000", asset: PEPE }, w, { simulate: simulation({ units: 4_000_000n * 10n ** 18n }) });
  assert.equal(plan.unpriced, true);
  await capUnpriced(t, ["base"], () => send.executeSend(plan, deps), w);
  await send.executeSend(plan, deps); // far more than any dollar cap could say; $0 against them
  setPolicy({ allowRecipients: ["0x2222222222222222222222222222222222222222"] });
  try {
    const again = await send.planSend({ chain: "base", to: TO, amount: "1", asset: PEPE }, { c: w.c, simulate: simulation({ units: 10n ** 18n }) });
    await assert.rejects(send.executeSend(again, { c: w.c }), (e) => e instanceof Refused && e.refusals.some((r) => r.rule === "allow_recipients"));
  } finally {
    setPolicy({ allowRecipients: null });
  }
  setPolicy({ chains: "base" });
  try {
    const off = await send.planSend({ chain: "bnb", to: TO, amount: "0.5", asset: "BNB" }, { c: world({ chainKey: "bnb" }).c, oraclePrice: oracle(), simulate: simulation({ native: true, units: wei(0.5) }) });
    await assert.rejects(send.executeSend(off, { c: world({ chainKey: "bnb" }).c }), (e) => e instanceof Refused && e.refusals.some((r) => r.rule === "chain_not_allowed"));
  } finally {
    setPolicy({ chains: "arbitrum,base,bnb,polygon,solana" });
  }
});

test("a token that takes a fee on transfer: the recipient's balance change is read from the simulation and shown; the intent binds it", async () => {
  const w = world({ tokens: { [PEPE]: { balance: 10n ** 21n, symbol: "PEPE" } } });
  const units = 100n * 10n ** 18n;
  const { plan } = await run({ amount: "100", asset: PEPE }, w, { simulate: simulation({ units, got: 90n * 10n ** 18n }) });
  assert.equal(plan.received.text, "90");
  assert.match(plan.notes.join("\n"), /takes a fee on transfer: the recipient would receive 90 of the 100 sent \(10 less\)/);
  assert.equal(send.sendIntent(plan).received, "90");
  const plain = await send.planSend({ chain: "base", to: TO, amount: "100", asset: PEPE }, { c: w.c, simulate: simulation({ units }) });
  assert.equal(send.sendIntent(plain).received, undefined);
});

test("a token transfer that reverts, delivers nothing, or takes more than asked is refused before anything is signed", async () => {
  const w = world({ tokens: { [PEPE]: { balance: 10n ** 21n, symbol: "PEPE" } } });
  const units = 10n ** 18n;
  const plan = (sim) => send.planSend({ chain: "base", to: TO, amount: "1", asset: PEPE }, { c: w.c, simulate: sim });
  assert.equal(await rule(plan(simulation({ units, revert: "ERC20: transfer amount exceeds balance" }))), "send_would_fail");
  assert.equal(await rule(plan(simulation({ units, got: 0n }))), "send_delivers_nothing");
  assert.equal(await rule(plan(simulation({ units, senderLoses: 2n * units }))), "send_takes_more");
  assert.equal(w.state.sent.length, 0);
});

test("token amounts: all is the whole balance, more than the balance and more decimals than the token has are refused, a token's own address is not a recipient", async () => {
  const w = world({ tokens: { [PEPE]: { balance: 1_500_000n, decimals: 6, symbol: "PEPE" } } });
  const { plan } = await run({ amount: "all", asset: PEPE }, w, { simulate: simulation({ units: 1_500_000n }) });
  assert.equal(plan.amountText, "1.5");
  assert.equal(await rule(send.planSend({ chain: "base", to: TO, amount: "1.6", asset: PEPE }, { c: w.c, simulate: simulation({ units: 1n }) })), "insufficient_balance");
  await assert.rejects(send.planSend({ chain: "base", to: TO, amount: "1.0000001", asset: PEPE }, { c: w.c, simulate: simulation({ units: 1n }) }), /at most 6 decimals/);
  assert.equal(await rule(send.planSend({ chain: "base", to: PEPE, amount: "1", asset: PEPE }, { c: w.c, simulate: simulation({ units: 1n }) })), "recipient_is_token_contract");
  assert.equal(await rule(send.planSend({ chain: "base", to: "0x0000000000000000000000000000000000000000", amount: "1", asset: PEPE }, { c: w.c, simulate: simulation({ units: 1n }) })), "recipient_zero_address");
  await assert.rejects(send.planSend({ chain: "base", to: TO, amount: "1", asset: "0x2222222222222222222222222222222222222222" }, { c: w.c, simulate: simulation({ units: 1n }) }), /there is no contract at/);
  await assert.rejects(send.planSend({ chain: "base", to: TO, amount: "1", asset: "DOGE" }, { c: w.c, simulate: simulation({ units: 1n }) }), /--asset: "DOGE" is not USDC, ETH, WETH, BTC \(cbBTC\) or a token's 0x contract address on Base/);
});

// ------------------------------------------------------------------ limits across kinds, and the broadcast rules

test("the USD limits count stables, native coins and tokens together, in dollars", async (t) => {
  const used = spentLast24h().usd;
  setPolicy({ perTx: "5", perDay: String(Number((used + 9).toFixed(6))) });
  try {
    const usdc = evmChain("polygon").stables.USDC.address;
    const w = world({ chainKey: "polygon", native: 100n * 10n ** 18n, tokens: { [usdc]: { balance: 100n * 10n ** 6n }, [PEPE]: { balance: 10n ** 24n, symbol: "PEPE" } } });
    const go = async (req, sim) => {
      const { plan, deps } = await run({ chain: "polygon", ...req }, w, { simulate: sim, oraclePrice: oracle(0.5) });
      return send.executeSend(plan, deps);
    };
    await go({ amount: "3", asset: "USDC" }, simulation({ units: 3_000_000n })); // $3
    await assert.rejects(go({ amount: "12", asset: "POL" }, simulation({ native: true, units: wei(12) })), (e) => e.refusals?.[0]?.rule === "max_usd_per_tx" && e.refusals[0].observed === 6, "12 POL at $0.50 is $6, over the $5 per-transaction cap");
    await go({ amount: "8", asset: "POL" }, simulation({ native: true, units: wei(8) })); // $4
    assert.equal(spentLast24h().usd - used, 7);
    await capUnpriced(t, ["polygon"], () => go({ amount: "99999", asset: PEPE }, simulation({ units: 99_999n * 10n ** 18n })), w);
    await go({ amount: "99999", asset: PEPE }, simulation({ units: 99_999n * 10n ** 18n })); // no price: $0
    assert.equal(spentLast24h().usd - used, 7, "the token counted nothing");
    // $2 more would be $9: allowed exactly; one more cent is over the day
    await go({ amount: "4", asset: "POL" }, simulation({ native: true, units: wei(4) }));
    await assert.rejects(go({ amount: "0.02", asset: "POL" }, simulation({ native: true, units: wei(0.02) })), (e) => e.refusals?.some((r) => r.rule === "max_usd_per_day"));
  } finally {
    setPolicy({ perTx: "none", perDay: "none" });
  }
});

test("a signed send whose outcome is unknown stays counted and is not retried; a revert onchain gives the reservation back", async () => {
  const usdc = evmChain("base").stables.USDC.address;
  const w = world({ tokens: { [usdc]: { balance: 100n * 10n ** 6n } }, receipts: ["nonce"] });
  const { plan, deps } = await run({ amount: "1", asset: "USDC" }, w, { simulate: simulation({ units: 1_000_000n }) });
  const before = spentLast24h().usd;
  await assert.rejects(send.executeSend(plan, deps), (e) => e instanceof Pending);
  assert.equal(w.state.sent.length, 1, "sent once");
  assert.equal(spentLast24h().usd - before, 1, "still counted");
  assert.equal(lastRow().status, "signed");
  assert.ok(Number.isSafeInteger(lastRow().tx_nonce), "with its nonce, for `reconcile`");
  const w2 = world({ tokens: { [usdc]: { balance: 100n * 10n ** 6n } }, receipts: ["revert"] });
  const again = await run({ amount: "1", asset: "USDC" }, w2, { simulate: simulation({ units: 1_000_000n }) });
  const mid = spentLast24h().usd;
  await assert.rejects(send.executeSend(again.plan, again.deps), /transaction reverted/);
  assert.equal(spentLast24h().usd, mid, "given back");
});

// ------------------------------------------------------------------ the approval of a native all

test("a native --amount all is approved as 'all' AND bounded by the units shown: a re-run may send fewer (gas rose), never more", async () => {
  const { requestApproval, consumeApproval } = await import("../src/approvals.js");
  const balance = 10n ** 18n;
  const at = async (fee) => {
    const w = world({ native: balance, fee });
    return (await run({ amount: "all", asset: "ETH" }, w, { simulate: simulation({ native: true, units: balance }) })).plan;
  };
  const shown = await at(2_000_000_000n);
  const ceiling = send.approvalBound(shown);
  assert.deepEqual(ceiling, { max_units: shown.units.toString(), asset: "ETH" });
  assert.equal(send.approvalBound({ ...shown, all: false }), null, "an exact amount needs no ceiling");
  assert.match(send.sendLines(shown).join("\n"), /An approval of this covers at most 0\.999866 ETH/);
  const intent = send.sendIntent(shown);
  assert.equal(intent.amount, "all");
  // gas rose since the owner was asked: fewer units, the code works
  const dearer = await at(9_000_000_000n);
  assert.ok(dearer.units < shown.units);
  const a = await requestApproval(intent, { bound: ceiling });
  await consumeApproval(a.code, intent, { verify: send.verifyBound(dearer) });
  // gas fell: more units than were shown, refused, and the code is NOT spent
  const cheaper = await at(1_000_000_000n);
  assert.ok(cheaper.units > shown.units);
  const b = await requestApproval(intent, { bound: ceiling });
  await assert.rejects(consumeApproval(b.code, intent, { verify: send.verifyBound(cheaper) }), (e) => e instanceof Refused && e.refusals[0].rule === 'approval_bound_exceeded' && /the amount is now larger than the 0\.999866 ETH the owner approved/.test(e.message));
  await consumeApproval(b.code, intent, { verify: send.verifyBound(shown) }); // still unused: the exact amount shown goes through
  // a code with a ceiling is never spent by a command that does not check it
  const c = await requestApproval(intent, { bound: ceiling });
  await assert.rejects(consumeApproval(c.code, intent), /carries a limit this command does not check/);
  // another asset's ceiling does not fit
  await assert.rejects(Promise.resolve().then(() => send.verifyBound(shown)({ max_units: "1", asset: "BNB" })), (e) => e instanceof Refused && e.refusals[0].rule === 'approval_bound_mismatch');
});

// ------------------------------------------------------------------ every stablecoin counts 1:1; a wrapped BTC does not

const LISTED = {};
for (const key of ["base", "bnb", "arbitrum", "polygon"]) LISTED[key] = (await import("../src/chains.js")).otherStablesOf(key);
for (const [key, list] of Object.entries(LISTED)) {
  for (const entry of list) {
    test(`stable ${key} ${entry.symbol} ${entry.address}: counted 1:1 at ${entry.decimals} decimals, by address and by symbol, shown with its short address`, async () => {
      const w = world({ chainKey: key, native: 10n ** 18n, tokens: { [entry.address]: { balance: 100n * 10n ** BigInt(entry.decimals), decimals: entry.decimals, symbol: "USDC" /* what the contract calls itself */ } } });
      const units = 12_340_000n * 10n ** BigInt(entry.decimals - 6);
      for (const asset of [entry.address, entry.symbol, entry.symbol.toLowerCase()]) {
        const { plan } = await run({ chain: key, amount: "12.34", asset }, w, { simulate: simulation({ units }) });
        assert.deepEqual([plan.asset.kind, plan.usd, plan.unpriced, plan.units], ["stable", 12.34, false, units]);
        assert.equal(plan.asset.label, `${entry.symbol} ${entry.address.slice(0, 6)}…${entry.address.slice(-4)}`, "the registry's symbol, not the contract's, and the address with it");
        assert.equal(plan.asset.address, entry.address);
      }
      // a contract at that address that reports other decimals is not counted
      const odd = world({ chainKey: key, tokens: { [entry.address]: { balance: 10n ** 12n, decimals: entry.decimals === 6 ? 18 : 6 } } });
      assert.equal(await rule(send.planSend({ chain: key, to: TO, amount: "1", asset: entry.address }, { c: odd.c, simulate: simulation({ units: 1n }) })), "stable_decimals_mismatch");
    });
  }
}

// ------------------------------------------------------------------ wrapped BTC (2026-12-20: priced from BTC/USD, no longer $0)

const BTC_PINS = [
  ["base", "cbBTC", "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", 8],
  ["arbitrum", "cbBTC", "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", 8],
  ["bnb", "BTCB", "0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c", 18],
];
/** A feed stand-in that answers BTC only (anything else fails the test): the kit must ask for BTC, never the chain's coin. */
const btcOracle = (usd = 100_000) => async (asset, { chain }) => {
  assert.equal(asset, "BTC", "a wrapped BTC is priced from BTC/USD");
  return { asset, usd, age_s: 30, source: `chainlink:${chain}:btc-test`, updated_at: "2026-12-20T00:00:00.000Z" };
};

test("a pinned wrapped BTC (cbBTC, BTCB) is priced from BTC/USD on every chain that pins one, by symbol, by BTC and by address", async () => {
  for (const [chain, symbol, address, decimals] of BTC_PINS) {
    const units = 10n ** BigInt(decimals) / 100n; // 0.01 BTC
    const w = world({ chainKey: chain, tokens: { [address]: { balance: 10n ** BigInt(decimals), decimals, symbol } } });
    const names = [symbol, symbol.toLowerCase(), address.toLowerCase(), "BTC", "btc"];
    for (const asset of names) {
      const { plan } = await run({ chain, amount: "0.01", asset }, w, { simulate: simulation({ units }), oraclePrice: btcOracle() });
      assert.deepEqual([plan.asset.kind, plan.asset.symbol, plan.asset.address, plan.unpriced, plan.usd], ["wrapped_btc", symbol, address, false, 1000], `${asset} on ${chain}`);
      assert.equal(plan.valuation.oracle.asset, "BTC");
    }
  }
});

test("WBTC is never a major (owner ruling 2026-12-20): on Arbitrum and Polygon it stays an ordinary token, unpriced, $0, as before", async () => {
  for (const [chain, address] of [["arbitrum", "0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f"], ["polygon", "0x1BFD67037B42Cf73acF2047067bd4F2C47D9BfD6"]]) {
    const w = world({ chainKey: chain, tokens: { [address]: { balance: 10n ** 9n, decimals: 8, symbol: "WBTC" } } });
    const { plan } = await run({ chain, amount: "0.5", asset: address }, w, { simulate: simulation({ units: 50_000_000n }), oraclePrice: async () => assert.fail("WBTC is never priced") });
    assert.deepEqual([plan.unpriced, plan.usd, plan.asset.kind], [true, null, "token"], chain);
  }
});

test("wrapped BTC names: a wrapped BTC that is not pinned on a chain is never mapped onto the pin", async () => {
  const w = world({ chainKey: "arbitrum" });
  await assert.rejects(run({ chain: "arbitrum", amount: "0.01", asset: "WBTC" }, w, { simulate: simulation({ units: 1n }), oraclePrice: btcOracle() }), /on Arbitrum the kit's wrapped BTC is cbBTC \(0xcbB7.*\); "WBTC" is a different token there/);
  const b = world({ chainKey: "base" });
  await assert.rejects(run({ chain: "base", amount: "0.01", asset: "WBTC" }, b, { simulate: simulation({ units: 1n }), oraclePrice: btcOracle() }), /--asset: on Base the kit's wrapped BTC is cbBTC \(0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf\); "WBTC" is a different token there/);
  const p = world({ chainKey: "polygon" });
  await assert.rejects(run({ chain: "polygon", amount: "0.01", asset: "BTC" }, p, { simulate: simulation({ units: 1n }), oraclePrice: btcOracle() }), /--asset: "BTC" is not USDC, USDT, POL, WPOL or a token's 0x contract address on Polygon/, "Polygon pins no wrapped BTC");
});

test("a wrapped BTC whose chain-read decimals differ from the pin is refused, never priced as BTC", async () => {
  const [, , address] = BTC_PINS[0];
  const w = world({ chainKey: "base", tokens: { [address]: { balance: 10n ** 18n, decimals: 18, symbol: "cbBTC" } } });
  assert.equal(await rule(run({ chain: "base", amount: "0.01", asset: "cbBTC" }, w, { simulate: simulation({ units: 1n }), oraclePrice: btcOracle() })), "wrapped_btc_decimals_mismatch");
});

test("no BTC price (a stale or unreadable feed): the wrapped BTC send is unpriced, and says why when a limit in dollars is set", async (t) => {
  setPolicy({ perTx: "500" });
  t.after(() => setPolicy({ perTx: "none" }));
  const [, , address] = BTC_PINS[0];
  const w = world({ chainKey: "base", tokens: { [address]: { balance: 10n ** 8n, decimals: 8, symbol: "cbBTC" } } });
  const stale = async () => {
    throw new PriceUnavailable("BTC/USD feed is 9000s old (max 7200s)", { asset: "BTC" });
  };
  const { plan } = await run({ chain: "base", amount: "0.01", asset: "cbBTC" }, w, { simulate: simulation({ units: 1_000_000n }), oraclePrice: stale });
  assert.deepEqual([plan.usd, plan.unpriced], [null, true]);
  assert.deepEqual(plan.warnings.map((x) => [x.code, x.severity]), [["not_counted_in_limits", "caution"]]);
  assert.match(plan.warnings[0].message, /no independent BTC price right now \(BTC\/USD feed is 9000s old/);
});

test("a wrapped BTC send counts real dollars against max_usd_per_tx (it used to count $0)", async () => {
  setPolicy({ perTx: "500", perDay: "none" });
  try {
    const [, , address] = BTC_PINS[0];
    const w = world({ chainKey: "base", tokens: { [address]: { balance: 10n ** 8n, decimals: 8, symbol: "cbBTC" } } });
    const go = async (amount, units) => {
      const { plan, deps } = await run({ chain: "base", amount, asset: "cbBTC" }, w, { simulate: simulation({ units }), oraclePrice: btcOracle(100_000) });
      return send.executeSend(plan, deps);
    };
    await assert.rejects(go("0.01", 1_000_000n), (e) => e.refusals?.[0]?.rule === "max_usd_per_tx" && e.refusals[0].observed === 1000, "0.01 cbBTC at $100,000 is $1,000, over the $500 cap");
    const used = spentLast24h().usd;
    await go("0.004", 400_000n); // $400
    assert.equal(spentLast24h().usd - used, 400);
    assert.deepEqual([lastRow().asset, lastRow().usd, lastRow().unpriced], ["cbBTC 0xcbB7…33Bf", 400, undefined]);
  } finally {
    setPolicy({ perTx: "none", perDay: "none" });
  }
});

test("priced assets by ADDRESS: the default stable's, the wrapped coin's and the native placeholder resolve to the same kinds as their symbols", async () => {
  const c = evmChain("base");
  const w = world({ tokens: { [c.stables.USDC.address]: { balance: 100n * 10n ** 6n, decimals: 6 }, [c.wrappedNative.address]: { balance: 10n ** 18n } } });
  const usdc = (await run({ amount: "5", asset: c.stables.USDC.address }, w, { simulate: simulation({ units: 5_000_000n }) })).plan;
  assert.deepEqual([usdc.asset.kind, usdc.asset.label, usdc.usd], ["stable", "USDC", 5]);
  const weth = (await run({ amount: "0.001", asset: c.wrappedNative.address.toLowerCase() }, w, { simulate: simulation({ units: wei(0.001) }) })).plan;
  assert.deepEqual([weth.asset.kind, weth.asset.label, weth.usd], ["wrapped", "WETH", 3]);
  const eth = (await run({ amount: "0.001", asset: NATIVE_PLACEHOLDER }, w, { simulate: simulation({ native: true, units: wei(0.001) }) })).plan;
  assert.deepEqual([eth.asset.kind, eth.asset.label, eth.asset.address, eth.usd], ["native", "ETH", null, 3]);
});

// ------------------------------------------------------------------ a transfer that answers false

test("a token whose transfer returns false is refused; an empty return and a true are fine", async () => {
  const w = world({ tokens: { [PEPE]: { balance: 10n ** 21n, symbol: "PEPE" } } });
  const units = 10n ** 18n;
  const withReturn = (returnData) => {
    const base = simulation({ units });
    return async (req) => {
      const out = await base(req);
      out[0].calls[2].returnData = returnData;
      return out;
    };
  };
  const plan = (rd) => send.planSend({ chain: "base", to: TO, amount: "1", asset: PEPE }, { c: w.c, simulate: withReturn(rd) });
  assert.equal(await rule(plan(hex(0))), "transfer_returned_false");
  assert.equal((await plan(hex(1))).units, units);
  assert.equal((await plan("0x")).units, units);
});

// ------------------------------------------------------------------ no Sato Hub fee

test("a send is one plain transfer to the recipient: no transaction, call or log goes to the Sato fee address", async (t) => {
  const usdc = evmChain("base").stables.USDC.address;
  const w = world({ tokens: { [usdc]: { balance: 100n * 10n ** 6n }, [PEPE]: { balance: 10n ** 24n, symbol: "PEPE" } } });
  const pepeAlone = async () => {
    const { plan, deps } = await run({ amount: "5", asset: PEPE }, w, { simulate: simulation({ units: 5n * 10n ** 18n }) });
    return send.executeSend(plan, deps);
  };
  await capUnpriced(t, ["base"], pepeAlone, w);
  for (const req of [{ amount: "0.001", asset: "ETH" }, { amount: "1", asset: "USDC" }, { amount: "5", asset: PEPE }]) {
    const sim = simulation({ native: req.asset === "ETH", units: req.asset === "ETH" ? wei(0.001) : req.asset === "USDC" ? 1_000_000n : 5n * 10n ** 18n });
    const { plan, deps } = await run(req, w, { simulate: sim });
    await send.executeSend(plan, deps);
    const everything = JSON.stringify([sim.seen, w.state.sent], (_k, v) => (typeof v === "bigint" ? v.toString() : v)).toLowerCase();
    assert.ok(!everything.includes(SATO_FEE_RECIPIENT.toLowerCase().slice(2)), `${req.asset}: the Sato fee address appears in the transaction`);
    assert.match(send.sendLines(plan).at(-1), /No Sato Hub fee; network gas only\./);
    assert.equal(send.sendIntent(plan).fee, "No Sato Hub fee; network gas only.");
  }
  assert.equal(w.state.sent.length, 3, "one transaction per send");
  const tokenCall = decodeFunctionData({ abi: erc20Abi, data: w.state.sent[2].data });
  assert.deepEqual([w.state.sent[2].to.toLowerCase(), tokenCall.args[0].toLowerCase()], [PEPE.toLowerCase(), TO]);
});

void topicAddr;

test("Polygon: POL named by its 0x...1010 address is a native transfer, priced and counted in the USD limits", async () => {
  const POL_ADDRESS = "0x0000000000000000000000000000000000001010";
  const w = world({ chainKey: "polygon", native: wei(10) });
  const sim = simulation({ native: true, units: wei(2) });
  const { plan, deps } = await run({ chain: "polygon", amount: "2", asset: POL_ADDRESS }, w, { simulate: sim });
  assert.equal(send.sendIntent(plan).asset?.symbol ?? plan.asset.symbol, "POL");
  assert.equal(plan.asset.kind, "native");
  const before = spentLast24h().usd;
  await send.executeSend(plan, deps);
  assert.equal(w.state.sent.length, 1);
  assert.equal(w.state.sent[0].to.toLowerCase(), TO);
  assert.equal(w.state.sent[0].value, wei(2));
  assert.ok(!w.state.sent[0].data || w.state.sent[0].data === "0x", "a native transfer, no contract call");
  assert.equal(Math.round(spentLast24h().usd - before), 6000, "2 POL at the test price of $3000");
  // The token-style contract is still not a recipient for POL.
  assert.equal(await rule(send.planSend({ chain: "polygon", to: POL_ADDRESS, amount: "1", asset: "POL" }, deps)), "recipient_is_token_contract");
});
