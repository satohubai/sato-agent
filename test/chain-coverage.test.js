// Ethereum and Optimism, offline: what is on per chain and why the rest is off, sends of the coin and the pinned stablecoins (Ethereum's
// USDT returns nothing), a wrong chain id from an RPC, the owner's chain list and the optional network fee cap, and the signed bytes of a
// transfer on each. The chain is a stand-in; no test reaches a real network.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createWalletClient, custom, encodeFunctionData, erc20Abi, parseTransaction } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { mainnet, optimism } from "viem/chains";
import { freshHome, raisesInForce } from "./helpers.js";
import { fakeChain } from "./swap-evm-helpers.js";

freshHome();
const chains = await import("../src/chains.js");
const coverage = await import("../src/coverage/chains.js");
const { PREVIEW_CHAIN } = await import("../src/price-preview.js");
const { initWallet, addresses } = await import("../src/wallet.js");
const policy = await import("../src/policy.js");
const setPolicy = raisesInForce(policy.setPolicy);
const { Refused } = await import("../src/errors.js");
const { actions, spentLast24h } = await import("../src/ledger.js");
const { signEvmTx } = await import("../src/signers/sign.js");
const { clients } = await import("../src/base.js");
const send = await import("../src/send/index.js");
const { sizeSwap } = await import("../src/swap/run.js");

initWallet();
const me = addresses().base;
const TO = "0x1111111111111111111111111111111111111111";
const NEW = ["ethereum", "optimism"];
const YES = ["balances", "send", "fund", "overview", "report", "practice"];
const REAL_FETCH = globalThis.fetch; // only for the local stand-in RPC below
globalThis.fetch =async (url) => assert.fail(`a network request: ${url}`);

const hex = (n) => `0x${BigInt(n).toString(16).padStart(64, "0")}`;
const oracle = (usd = 3000) => async (asset, { chain }) => ({ asset, usd, age_s: 12, source: `chainlink:${chain}:test`, updated_at: "2026-12-23T00:00:00.000Z" });
const refusedBy = async (p) => {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof Refused, `expected a refusal, got ${e?.stack}`);
    return e.refusals[0];
  }
  assert.fail("expected a refusal");
};

// ---------------------------------------------------------------- the matrix

test("every chain and capability is either supported or has a reason; Ethereum and Optimism offer exactly the wallet ones", () => {
  const matrix = coverage.chainMatrix();
  assert.deepEqual(matrix.map((c) => c.chain), chains.chainKeys());
  for (const c of matrix) {
    assert.deepEqual(Object.keys(c.capabilities), coverage.CAPABILITIES);
    for (const [name, v] of Object.entries(c.capabilities)) {
      if (v.supported) assert.deepEqual(v, { supported: true }, `${c.chain} ${name}`);
      else assert.ok(v.supported === false && v.reason.length > 10, `${c.chain} ${name} says why`);
    }
  }
  for (const key of NEW) {
    const c = matrix.find((x) => x.chain === key);
    assert.deepEqual(coverage.CAPABILITIES.filter((n) => c.capabilities[n].supported), YES, key);
  }
  // The price preview is on where the preview code asks, and nowhere else.
  assert.deepEqual(chains.chainKeys().filter((k) => coverage.reasonFor(k, "price_preview") === null), [PREVIEW_CHAIN]);
});

test("a chain may lack a pin only by saying so, with a reason, and nothing that needs it may be on", () => {
  const entry = chains.evmChain("ethereum");
  const check = (patch) => () => chains.checkEvmEntry("ethereum", { ...entry, ...patch });
  assert.doesNotThrow(check({}));
  assert.throws(check({ absent: {} }), /kyber/);
  assert.throws(check({ absent: { ...entry.absent, kyber: "" } }), /kyber/);
  assert.throws(check({ absent: { ...entry.absent, chainlink: "no" } }), /chainlink/);
  assert.throws(check({ features: { ...entry.features, swap: true } }), /./);
  assert.throws(check({ features: { ...entry.features, register: true } }), /./);
});

test("the pinned tokens, and USDC.e is never USDC", () => {
  assert.deepEqual(Object.values(chains.evmChain("ethereum").stables).map((s) => [s.symbol, s.address, s.decimals]), [
    ["USDC", "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", 6],
    ["USDT", "0xdAC17F958D2ee523a2206206994597C13D831ec7", 6],
  ]);
  assert.deepEqual(Object.values(chains.evmChain("optimism").stables).map((s) => [s.symbol, s.address, s.decimals]), [["USDC", "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", 6]]);
  assert.deepEqual(chains.otherStablesOf("optimism").map((s) => [s.symbol, s.address]), [["USDC.e", "0x7F5c764cBc14f9669B88837ca1490cCa17c31607"]]);
});

test("a refusal on the new chains says the matrix's reason", async () => {
  setPolicy({ chains: "base,ethereum,optimism", perTx: "none", perDay: "none" });
  for (const key of NEW) {
    for (const feature of ["register", "checkout", "giftcards", "x402", "swap"]) {
      const why = coverage.reasonFor(key, coverage.capabilityOfFeature(feature));
      assert.throws(() => policy.evmChainFor(key, feature), (e) => e instanceof Refused && e.refusals[0].rule === "chain_no_feature" && e.message.includes(why), `${key} ${feature}`);
    }
    await assert.rejects(sizeSwap({ chain: key, from: "USDC", to: "ETH", amount: "5" }), (e) => e.message.includes(coverage.reasonFor(key, "swap")));
  }
});

test("chains: the command prints the matrix, and --json carries it; it needs no wallet", async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const home = mkdtempSync(join(tmpdir(), "sato-chains-cmd-"));
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("SATO_")));
  const cli = (args) => new Promise((resolve, reject) => execFile(process.execPath, ["bin/sato-agent.js", ...args], { cwd: root, env: { ...clean, HOME: home, SATO_AGENT_HOME: join(home, "kit") }, timeout: 60_000 }, (err, stdout) => (err ? reject(err) : resolve(stdout))));
  const doc = JSON.parse(await cli(["chains", "--json"]));
  assert.equal(doc.command, "chains");
  assert.deepEqual(doc.capabilities, coverage.CAPABILITIES);
  assert.deepEqual(doc.chains, coverage.chainMatrix());
  const text = await cli(["chains"]);
  assert.match(text, /Ethereum \(ethereum\): ETH, USDC and USDT/);
  assert.match(text, /no swap: Sato Hub's swap service for this kit covers/);
});

// ---------------------------------------------------------------- sends

/** A client for a send on `chainKey`: `fee` is the fee per gas the node quotes, `tokens` are the balances by address. */
function world(chainKey, { fee = 2_000_000_000n, tokens = {} } = {}) {
  const { c, state } = fakeChain({ address: me, chainKey, real: true });
  const info = Object.fromEntries(Object.entries(tokens).map(([a, t]) => [a.toLowerCase(), t]));
  c.pub.getBalance = async () => 10n ** 18n;
  c.pub.getCode = async ({ address }) => (info[address.toLowerCase()] ? "0x6080" : "0x");
  c.pub.estimateFeesPerGas = async () => ({ maxFeePerGas: fee, maxPriorityFeePerGas: 1n });
  c.pub.readContract = async ({ address, functionName }) => {
    if (functionName === "getL1Fee") return 1_000_000_000n; // Optimism's GasPriceOracle: the L1 data fee
    const t = info[address.toLowerCase()];
    if (!t) throw new Error("no such token");
    if (functionName === "balanceOf") return 10n ** 12n;
    if (functionName === "decimals") return t.decimals;
    if (functionName === "symbol") return t.symbol;
    return t.symbol;
  };
  return { c, state };
}

/** simulate() for a send. `empty`: the token's transfer returns nothing, as Ethereum's USDT does. */
function simulation({ native, units, empty = false }) {
  const call = (returnData, logs = []) => ({ status: "0x1", returnData, gasUsed: "0x5208", logs });
  return async () => {
    if (native) return [{ calls: [call("0x")] }];
    return [{ calls: [call(hex(1000n * units)), call(hex(0n)), call(empty ? "0x" : hex(1n)), call(hex(999n * units)), call(hex(units))] }];
  };
}

const SENDS = [
  ["ethereum", "ETH", "0.001", { native: true, units: 10n ** 15n }],
  ["ethereum", "USDC", "5", { units: 5_000_000n }],
  ["ethereum", "USDT", "5", { units: 5_000_000n, empty: true }],
  ["optimism", "ETH", "0.001", { native: true, units: 10n ** 15n }],
  ["optimism", "USDC", "5", { units: 5_000_000n }],
];
const tokensOn = (chain) => Object.fromEntries(Object.values(chains.evmChain(chain).stables).map((s) => [s.address, { symbol: s.symbol, decimals: s.decimals }]));
const depsFor = (chain, sim, extra = {}) => ({ c: world(chain, { tokens: tokensOn(chain), ...extra }).c, oraclePrice: oracle(), simulate: simulation(sim) });

test("send: the coin, USDC and USDT (which returns nothing) go out on each new chain, with the network fee shown", async () => {
  setPolicy({ chains: "base,ethereum,optimism", perTx: "none", perDay: "none" });
  for (const [chain, asset, amount, sim] of SENDS) {
    const { c, state } = world(chain, { tokens: tokensOn(chain) });
    const deps = { c, oraclePrice: oracle(), simulate: simulation(sim) };
    const plan = await send.planSend({ chain, to: TO, asset, amount }, deps);
    assert.ok(plan.gas_estimate.usd > 0, `${chain} ${asset}: a fee estimate`);
    assert.match(send.sendLines(plan).join("\n"), /Network fee on (Ethereum|Optimism): at most /);
    assert.deepEqual(send.sendFields(plan).gas_estimate, plan.gas_estimate);
    const done = await send.executeSend(plan, deps);
    assert.match(done.explorer, chain === "ethereum" ? /^https:\/\/etherscan\.io\/tx\/0x/ : /^https:\/\/optimistic\.etherscan\.io\/tx\/0x/);
    assert.equal(state.sent.length, 1, `${chain} ${asset}: one transaction`);
    assert.equal(actions().filter((a) => a.kind === "send").at(-1).status, "confirmed");
  }
});

test("the signer takes an exact approve-to-zero of Ethereum's USDT", async () => {
  const account = privateKeyToAccount(`0x${"11".repeat(32)}`);
  const wallet = createWalletClient({ account, chain: mainnet, transport: custom({ request: async () => "0x1" }) });
  const usdt = chains.evmChain("ethereum").stables.USDT.address;
  const data = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [TO, 0n] });
  const prepared = { type: "eip1559", chainId: 1, to: usdt, data, value: 0n, gas: 60_000n, nonce: 1, maxFeePerGas: 1_000_000n, maxPriorityFeePerGas: 1n };
  const signed = await signEvmTx({ account, wallet }, prepared, { chainId: 1, purpose: "evm_approve_exact", expect: { chain: "ethereum", asset: usdt, spender: TO, amountUnits: 0n } });
  assert.equal(parseTransaction(signed).to.toLowerCase(), usdt.toLowerCase());
});

// The bytes a transfer signs to on each chain with the test key (made of one repeated byte). Written once from viem's own signer; the
// kit's signer path must give the same.
for (const [chain, viemChain] of [["ethereum", mainnet], ["optimism", optimism]]) {
  test(`${chain}: a prepared EIP-1559 transfer signed through the signer is the same bytes`, async () => {
    const account = privateKeyToAccount(`0x${"11".repeat(32)}`);
    const wallet = createWalletClient({ account, chain: viemChain, transport: custom({ request: async () => `0x${viemChain.id.toString(16)}` }) });
    const usdc = chains.evmChain(chain).stables.USDC.address;
    const data = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [TO, 5_000_000n] });
    const prepared = { type: "eip1559", chainId: viemChain.id, to: usdc, data, value: 0n, gas: 80_000n, nonce: 3, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000n };
    const expect = { chain, asset: usdc, amountUnits: 5_000_000n, recipient: TO };
    const signed = await signEvmTx({ account, wallet }, prepared, { chainId: viemChain.id, purpose: "evm_transfer", expect });
    assert.equal(signed, GOLDEN[chain]);
    // The same request on the other chain's id is not signed with this declaration.
    await assert.rejects(signEvmTx({ account, wallet }, prepared, { chainId: viemChain.id, purpose: "evm_transfer", expect: { ...expect, recipient: "0x4444444444444444444444444444444444444444" } }), /did not sign/);
  });
}
const GOLDEN = {
  ethereum: "0x02f8af0103830f424084773594008301388094a0b86991c6218b36c1d19d4a2e9eb0ce3606eb4880b844a9059cbb000000000000000000000000111111111111111111111111111111111111111100000000000000000000000000000000000000000000000000000000004c4b40c080a04c206a5357b7252a4690559a1f90d950d842243338c9413105137d6d5d737f65a00e6b8c9202c17214f84bbb698cc6e6a74adbb0394ebf36eb08c64cc9f12b89df",
  optimism: "0x02f8af0a03830f4240847735940083013880940b2c639c533813f4aa9d7837caf62653d097ff8580b844a9059cbb000000000000000000000000111111111111111111111111111111111111111100000000000000000000000000000000000000000000000000000000004c4b40c080a0bb1cdf90ff4c22780363b4248c09be97c35d24e0bafbc0b1733786c9fd23a6f2a01d265e8e1e68ddffcceff41229c13c094ea6ab8b65512447177cd2c8aeb8ce12",
};

test("an RPC that answers as another chain is refused: nothing is read from it", async () => {
  for (const key of NEW) {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const { id } = JSON.parse(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id, result: "0x2105" }));
      });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const real = globalThis.fetch;
    const local = `http://127.0.0.1:${server.address().port}`;
    const env = chains.evmChain(key).rpcEnv;
    process.env[env] = local;
    globalThis.fetch = REAL_FETCH;
    try {
      await assert.rejects(clients(undefined, key).pub.getBalance({ address: me }), /chain/i);
    } finally {
      globalThis.fetch = real;
      delete process.env[env];
      server.close();
    }
  }
});

// ---------------------------------------------------------------- the owner's chain list and the fee cap

test("a wallet set up before these chains does not get them by itself; adding one is a logged raise", async () => {
  setPolicy({ chains: "base" });
  for (const key of NEW) assert.throws(() => policy.evmChainFor(key, "send"), (e) => e instanceof Refused && e.refusals[0].rule === "chain_not_allowed");
  setPolicy({ perTx: "100" });
  assert.deepEqual(policy.loadPolicy().chains, ["base"]);
  const { raises } = await policy.setPolicy({ chains: "base,ethereum" });
  assert.match(raises.join("; "), /chains widened/);
});

test("max_gas_usd_per_tx: unset changes nothing; set, it refuses before signing; raising or removing it waits", async () => {
  setPolicy({ chains: "base,ethereum,optimism", perTx: "none", perDay: "none" });
  assert.equal(Object.hasOwn(policy.loadPolicy(), "max_gas_usd_per_tx"), false);
  const req = { chain: "ethereum", to: TO, asset: "USDC", amount: "5" };
  const dear = () => depsFor("ethereum", { units: 5_000_000n }, { fee: 30_000_000_000n });
  const uncapped = dear();
  const plan = await send.planSend(req, uncapped);
  const spent = spentLast24h().usd;

  setPolicy({ maxGasUsdPerTx: "0.01" });
  assert.equal(policy.loadPolicy().max_gas_usd_per_tx, 0.01);
  assert.equal((await refusedBy(send.planSend(req, dear()))).rule, "max_gas_usd_per_tx");
  // A plan made before the cap is held to it at the signing step, and the reservation is given back.
  assert.equal((await refusedBy(send.executeSend(plan, uncapped))).rule, "max_gas_usd_per_tx");
  assert.equal(spentLast24h().usd, spent);

  const raised = await policy.setPolicy({ maxGasUsdPerTx: "none" });
  assert.match(raised.raises.join("; "), /max_gas_usd_per_tx/);
  assert.equal(policy.loadPolicy().max_gas_usd_per_tx, 0.01, "still in force while the removal waits");

  setPolicy({ maxGasUsdPerTx: "1000" });
  const { c, state } = world("ethereum", { tokens: tokensOn("ethereum"), fee: 30_000_000_000n });
  const deps = { c, oraclePrice: oracle(), simulate: simulation({ units: 5_000_000n }) };
  const ok = await send.planSend(req, deps);
  assert.ok(ok.gas_estimate.usd > 0.01 && ok.gas_estimate.usd <= 1000);
  assert.equal(state.sent.length, 0);
});
