// Selling or bridging more than the wallet holds (src/enough.js): said before any quote is asked for, in words that name the asset, the
// amount, the balance and the chain. A balance that cannot be read, or that covers the amount, changes nothing. Offline: the chain
// clients, Sato Hub and the planners are fakes.

import assert from "node:assert/strict";
import test from "node:test";
import { freshHome, raisesInForce } from "./helpers.js";

freshHome();
const { initWallet } = await import("../src/wallet.js");
const { setPolicy: setPolicyAt } = await import("../src/policy.js");
const setPolicy = raisesInForce(setPolicyAt);
const { Refused } = await import("../src/errors.js");
const { USDC_MINT } = await import("../src/solana.js");
const { evmChain } = await import("../src/chains.js");
const { runSwap, prepareSwap, sizeSwap } = await import("../src/swap/run.js");
const { runBridge } = await import("../src/bridge/run.js");

initWallet();
setPolicy({ chains: "base,bnb,arbitrum,polygon,ethereum,optimism,solana", perTx: "100000", perDay: "none", swapSlippageBps: "100", maxTradesPerDay: "50", bridges: "on" });

const TOKEN = "0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed";
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB5YaB1pPB263";
const HOLDER = "0x1111111111111111111111111111111111111111";
const HOLDER_SOL = "So11111111111111111111111111111111111111112";
const wei = (n) => BigInt(Math.round(n * 1e6)) * 10n ** 12n;
const price = async (asset) => ({ asset, usd: 1, updated_at: "2026-12-28T00:00:00Z", age_s: 20, source: "test" });

/** What was asked, in order. `REACHED` is the error every fake quote ends in: the trade got past the balance check. */
const REACHED = "a quote was asked for";
function rig({ native = null, token = null, evmToken = null, solToken = null, fail = null, planError = null } = {}) {
  const reads = [];
  const quotes = [];
  const quote = (name) => async () => {
    quotes.push(name);
    throw planError ?? new Error(REACHED);
  };
  const answer = (kind, value) => async (args) => {
    reads.push([kind, args?.address, args?.args?.[0]]);
    if (fail) throw new Error(fail);
    return value;
  };
  const send = (kind, value) => (owner) => ({ send: () => answer(kind, value)({ address: String(owner) }) });
  const accounts = (Array.isArray(token) ? token : []).map((amount) => ({ account: { data: { parsed: { info: { tokenAmount: { amount: String(amount) } } } } } }));
  const c = { account: { address: HOLDER }, pub: { getBalance: answer("native", native), readContract: answer("token", token) } };
  return {
    reads,
    quotes,
    deps: {
      oraclePrice: price,
      callTool: quote("hub"),
      publicQuote: quote("public"),
      ...(evmToken ? { resolveBaseToken: async () => ({ ...evmToken }) } : {}),
      ...(solToken ? { resolveSolanaToken: async (x) => (/^USDC$/i.test(x) ? { major: "USDC", mint: USDC_MINT, decimals: 6 } : solToken), assertSolanaTokenTradable: () => {} } : {}),
      planAndVerifyBaseSwap: quote("plan"),
      planSolanaSwap: quote("plan"),
      baseDeps: { c },
      c, // the bridge's name for the same client
      solDeps: { agent: HOLDER_SOL, sleep: async () => assert.fail("the check never waits to ask again"), rpc: { getBalance: send("native", { value: native }), getTokenAccountsByOwner: send("token", { value: accounts }) } },
    },
  };
}
const caught = (p) => p.then(() => assert.fail("it should have stopped"), (e) => e);
const refusalOf = async (p) => {
  const e = await caught(p);
  assert.ok(e instanceof Refused, e.stack);
  return e.refusals;
};
const dry = { dryRun: true };

const NATIVES = [["base", "ETH"], ["ethereum", "ETH"], ["optimism", "ETH"], ["arbitrum", "ETH"], ["bnb", "BNB"], ["polygon", "POL"]];

test("a native coin on every EVM chain: the message names the amount, the balance, the coin and the chain, and no quote is asked for", async () => {
  for (const [chain, coin] of NATIVES) {
    for (const mode of [dry, {}]) {
      const w = rig({ native: wei(44.91) });
      const refused = await refusalOf(runSwap({ chain, from: coin, to: "USDC", amount: "55" }, mode, w.deps));
      assert.deepEqual(refused, [{ rule: "insufficient_balance", limit: "44.91", observed: "55", message: `this swap sells 55 ${coin}, but the wallet holds 44.91 ${coin} on ${evmChain(chain).label}; nothing was signed. If it only just arrived, try again in a few seconds` }]);
      assert.deepEqual(w.reads, [["native", HOLDER, undefined]], "one read, of the address that sells");
      assert.deepEqual(w.quotes, []);
    }
  }
});

test("a stablecoin on every EVM chain, in its own decimals: one unit too little is refused, the exact balance is enough", async () => {
  for (const [chain, coin] of NATIVES) {
    const { decimals } = evmChain(chain).stables.USDC;
    const two = 2n * 10n ** BigInt(decimals);
    const sell = (token) => {
      const w = rig({ token });
      return { w, run: runSwap({ chain, from: "USDC", to: coin, amount: "2" }, dry, w.deps) };
    };
    const short = sell(two - 1n);
    const [r] = await refusalOf(short.run);
    assert.equal(r.message, `this swap sells 2 USDC, but the wallet holds 1.${"9".repeat(decimals)} USDC on ${evmChain(chain).label}; nothing was signed. If it only just arrived, try again in a few seconds`, "never rounded up to 2");
    assert.deepEqual([short.w.reads, short.w.quotes], [[["token", evmChain(chain).stables.USDC.address, HOLDER]], []]);
    const exact = sell(two);
    assert.equal((await caught(exact.run)).message, REACHED);
    assert.equal(exact.w.reads.length, 1);
    assert.ok(exact.w.quotes.length > 0);
  }
});

test("any other EVM token: the same, before its public quote", async () => {
  const evmToken = { symbol: "DEGEN", address: TOKEN, decimals: 18, native: false, major: false };
  const sell = { chain: "base", from: TOKEN, to: "USDC", amount: "5000" };
  const short = rig({ evmToken, token: wei(4999.5) });
  short.deps.resolveBaseToken = async (x) => (x === TOKEN ? { ...evmToken } : { symbol: "USDC", address: evmChain("base").stables.USDC.address, decimals: 6, major: true, native: false });
  const [r] = await refusalOf(runSwap(sell, dry, short.deps));
  assert.equal(r.rule, "insufficient_balance");
  assert.match(r.message, /^this swap sells 5000 DEGEN 0x4ed4…efed, but the wallet holds 4999\.5 DEGEN 0x4ed4…efed on Base;/i);
  assert.deepEqual(short.quotes, []);
});

test("Solana: SOL, USDC and a token, one unit too little and exactly enough, with no quote asked for when refused", async () => {
  const solToken = { major: null, mint: BONK, decimals: 5 };
  const cases = [
    { from: "SOL", to: "USDC", units: 2_000_000_000n, held: (n) => ({ native: n }), shown: "1.999999999 SOL", sells: "2 SOL" },
    { from: "USDC", to: "SOL", units: 2_000_000n, held: (n) => ({ token: [n - 5n, 5n] }), shown: "1.999999 USDC", sells: "2 USDC" },
    { from: BONK, to: "USDC", units: 200_000n, held: (n) => ({ token: [n], solToken }), shown: "1.99999 DezX…B263", sells: "2 DezX…B263" },
  ];
  for (const k of cases) {
    const req = { chain: "solana", from: k.from, to: k.to, amount: "2" };
    const short = rig(k.held(k.units - 1n));
    const [r] = await refusalOf(runSwap(req, dry, short.deps));
    assert.equal(r.rule, "insufficient_balance");
    assert.equal(r.message, `this swap sells ${k.sells}, but the wallet holds ${k.shown} on Solana; nothing was signed. If it only just arrived, try again in a few seconds`);
    assert.deepEqual([short.reads.length, short.reads[0][1], short.quotes], [1, HOLDER_SOL, []]);
    const exact = rig(k.held(k.units));
    await caught(runSwap(req, dry, exact.deps));
    assert.equal(exact.reads.length, 1);
    assert.ok(exact.quotes.length > 0, `${k.from}: exactly the balance goes on to a quote`);
  }
  // No token account at all is a balance of zero.
  const none = rig({ token: [] });
  assert.match((await refusalOf(runSwap({ chain: "solana", from: "USDC", to: "SOL", amount: "2" }, dry, none.deps)))[0].message, /holds 0 USDC on Solana/);
});

const BRIDGES = [["base", "USDC"], ["arbitrum", "USDC"], ["polygon", "USDC"], ["ethereum", "USDC"], ["optimism", "USDC"], ["base", "ETH"], ["arbitrum", "ETH"], ["ethereum", "ETH"], ["optimism", "ETH"]];

test("a bridge from every source chain: refused before Sato Hub is asked for an order; the exact balance goes on", async () => {
  for (const [chain, asset] of BRIDGES) {
    const one = asset === "ETH" ? 10n ** 18n : 10n ** 6n;
    const held = (n) => (asset === "ETH" ? { native: n } : { token: n });
    const req = { chain, toChain: chain === "base" ? "arbitrum" : "base", asset, amount: "25" };
    const short = rig(held((one * 108n) / 100n));
    const [r] = await refusalOf(runBridge(req, dry, short.deps));
    assert.deepEqual(r, { rule: "insufficient_balance", limit: "1.08", observed: "25", message: `this bridge sends 25 ${asset}, but the wallet holds 1.08 ${asset} on ${evmChain(chain).label}; nothing was signed. If it only just arrived, try again in a few seconds` });
    assert.deepEqual([short.reads.length, short.quotes], [1, []]);
    const tight = rig(held(25n * one - 1n));
    assert.equal((await refusalOf(runBridge(req, dry, tight.deps)))[0].limit, `24.${"9".repeat(asset === "ETH" ? 18 : 6)}`);
    const exact = rig(held(25n * one));
    assert.equal((await caught(runBridge(req, dry, exact.deps))).message, REACHED);
    assert.deepEqual([exact.reads.length, exact.quotes], [1, ["hub"]]);
  }
});

test("a balance that cannot be read, or that reads as nonsense, stops nothing", async () => {
  const swaps = [
    { chain: "polygon", from: "POL", to: "USDC", amount: "55" },
    { chain: "base", from: "USDC", to: "ETH", amount: "2" },
    { chain: "solana", from: "SOL", to: "USDC", amount: "2" },
    { chain: "solana", from: "USDC", to: "SOL", amount: "2" },
  ];
  for (const req of swaps) {
    // A limited RPC too: the check does not wait to ask again (`sleep` in the rig fails the test).
    for (const fail of ["fetch failed", "HTTP error (429): Too Many Requests"]) {
      const w = rig({ fail });
      const e = await caught(runSwap(req, dry, w.deps));
      assert.ok(!(e instanceof Refused) || e.refusals[0].rule !== "insufficient_balance", e.message);
      assert.deepEqual([w.reads.length, w.quotes.length > 0], [1, true], `${req.chain} ${req.from}: ${e.message}`);
    }
  }
  for (const native of [undefined, null, "0", 0, -1n]) {
    const w = rig({ native });
    if (native === undefined) w.deps.baseDeps.c.pub.getBalance = async () => undefined;
    assert.equal((await caught(runSwap(swaps[0], dry, w.deps))).message, REACHED, String(native));
  }
  const b = rig({ fail: "fetch failed" });
  assert.equal((await caught(runBridge({ chain: "base", toChain: "arbitrum", asset: "USDC", amount: "25" }, dry, b.deps))).message, REACHED);
});

test("the owner's limits come first, and `--amount all` reads the balance once", async () => {
  setPolicy({ perTx: "10" });
  const w = rig({ token: 0n });
  assert.equal((await refusalOf(runSwap({ chain: "base", from: "USDC", to: "ETH", amount: "20" }, dry, w.deps)))[0].rule, "max_usd_per_tx");
  assert.equal((await refusalOf(runBridge({ chain: "base", toChain: "arbitrum", asset: "USDC", amount: "20" }, dry, w.deps)))[0].rule, "max_usd_per_tx");
  assert.deepEqual(w.reads, []);
  setPolicy({ perTx: "100000" });
  let n = 0;
  const all = { ...rig().deps, tokenBalance: async () => (n++, 5_000_000n) };
  assert.equal((await caught(runBridge({ chain: "base", toChain: "arbitrum", asset: "USDC", amount: "all" }, dry, all))).message, REACHED);
  assert.equal(n, 1);
  const s = rig({ token: [700_000n], solToken: { major: null, mint: BONK, decimals: 5 } });
  assert.equal((await sizeSwap({ chain: "solana", from: BONK, to: "USDC", amount: "all" }, s.deps)).amount, "7");
  assert.equal(s.reads.length, 1);
});

const refused = (...rules) => new Refused(rules.map((rule) => ({ rule, limit: null, observed: null, message: rule })));

test("when only the simulation could tell: the clear reason takes its place, and only when the balance is read and too low", async () => {
  const req = { chain: "polygon", from: "POL", to: "USDC", amount: "55" };
  /** The first read fails, the later one answers `later`. */
  const lateRig = (later, planError) => {
    const w = rig({ planError });
    let n = 0;
    w.deps.baseDeps.c.pub.getBalance = async () => {
      if (n++ === 0 || later === null) throw new Error("fetch failed");
      return later;
    };
    return { ...w, count: () => n };
  };
  for (const rule of ["simulation_not_ok", "simulation_failed"]) {
    const w = lateRig(wei(44.91), refused(rule));
    const list = await refusalOf(runSwap(req, dry, w.deps));
    assert.deepEqual(list.map((r) => [r.rule, r.message]), [["insufficient_balance", "this swap sells 55 POL, but the wallet holds 44.91 POL on Polygon; nothing was signed. If it only just arrived, try again in a few seconds"]]);
    assert.equal(w.count(), 2);
  }
  // Another refusal in the same list is still told.
  assert.deepEqual((await refusalOf(runSwap(req, dry, lateRig(1n, refused("simulation_not_ok", "recipient_not_taker")).deps))).map((r) => r.rule), ["insufficient_balance", "recipient_not_taker"]);
  // Enough, or not readable: the same error, untouched. A refusal that is not a simulation's is never looked into.
  for (const later of [wei(55), null]) {
    const e = refused("simulation_not_ok");
    assert.equal(await caught(runSwap(req, dry, lateRig(later, e).deps)), e);
  }
  for (const rule of ["not_enough_pol", "fee_missing", "simulation_unavailable"]) {
    const e = refused(rule);
    const w = lateRig(1n, e);
    assert.equal(await caught(runSwap(req, dry, w.deps)), e);
    assert.equal(w.count(), 1);
  }
});

test("a coin that covers the amount but not the gas keeps its own refusal", async () => {
  const e = refused("not_enough_pol");
  const w = rig({ native: wei(55), planError: e });
  assert.equal(await caught(runSwap({ chain: "polygon", from: "POL", to: "USDC", amount: "55" }, dry, w.deps)), e);
});

test("the same for Solana's simulation ids and for a bridge", async () => {
  const signed = { verifySignature: async () => ({ signed_at: new Date().toISOString() }) };
  const sized = await sizeSwap({ chain: "solana", from: "USDC", to: "SOL", amount: "2" }, rig({ token: [2_000_000n] }).deps);
  for (const error of [refused("solana_swap.sim_failed"), Object.assign(new Error("Jupiter's own simulation failed"), { code: "solana_swap.jupiter_sim_insufficient_funds" })]) {
    const run = (units) => {
      const w = rig({ token: [units], planError: error });
      w.deps.callTool = async (_n, a) => ({ structured: { chain: "Solana", token_in: a.token_in, token_out: a.token_out, amount_in: a.amount_in, venue: "jupiter-aggregator", sato_fee_bps: 15, sato_fee_tier: "major", disclosure: "fee", route_id: "rt" } });
      return caught(prepareSwap({}, { ...w.deps, ...signed, sized }));
    };
    const short = await run(1_080_000n);
    assert.deepEqual(short.refusals?.map((r) => r.message), ["this swap sells 2 USDC, but the wallet holds 1.08 USDC on Solana; nothing was signed. If it only just arrived, try again in a few seconds"], short.stack);
    const own = await run(2_000_000n);
    if (error instanceof Refused) assert.deepEqual([own.refusals.map((r) => r.rule), /tried three times/.test(own.message)], [["solana_swap.sim_failed"], true], "no reason known: tried again from a fresh quote, then its own stop");
    else assert.equal(own, error);
  }

  // A bridge: the whole plan runs on fakes, and its own simulation says that the transfer fails.
  const { DLN_SOURCE } = await import("../src/bridge/run.js");
  const give = 1_000_000_000n;
  const fee = 10n ** 15n;
  const bridge = (later) => {
    const w = rig();
    let n = 0;
    return runBridge({ chain: "base", toChain: "arbitrum", asset: "USDC", amount: "1000" }, dry, {
      ...w.deps,
      oraclePrice: async (asset) => ({ ...(await price(asset)), usd: 2500 }),
      tokenBalance: async () => {
        if (n++ === 0) throw new Error("fetch failed");
        return later;
      },
      callTool: async () => ({ structured: { chain: "Base", tx: { to: DLN_SOURCE, data: `0xb9303701${"00".repeat(64)}`, value: String(fee), chain_id: 8453 }, meta: { signature: { signed_at: new Date().toISOString() } } } }),
      verifySignature: async () => ({ ok: true }),
      verifyDlnTx: async () => ({ giveAmount: give, takeAmount: 997_500_000n, fixFeeWei: fee, value: fee, feeBps: 25, approvalSpender: DLN_SOURCE, allowedTakerDst: "0x" }),
      readFixFee: async () => fee,
      readAllowance: async () => give,
      simulate: async () => [{ calls: [{ status: "0x0", error: { message: "execution reverted: TransferHelper: TRANSFER_FROM_FAILED" } }] }],
    });
  };
  assert.deepEqual((await refusalOf(bridge(1_080_000n))).map((r) => [r.rule, r.message]), [["insufficient_balance", "this bridge sends 1000 USDC, but the wallet holds 1.08 USDC on Base; nothing was signed. If it only just arrived, try again in a few seconds"]]);
  assert.deepEqual((await refusalOf(bridge(give))).map((r) => r.rule), ["simulation_failed"]);
});
