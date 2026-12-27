// Three chain-level rules: the L1 data fee on Base and Optimism counts towards the owner's network fee cap, an unread one is unknown
// (never 0), and Polygon's token-style address for POL means the native coin there and nowhere else. No network: every chain is fake.

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddress, parseTransaction } from "viem";

process.env.SATO_AGENT_HOME = mkdtempSync(join(tmpdir(), "chain-fixes-"));

const { gasEstimate, gasLine, assertEstimateUnderCap, assertPreparedUnderCap } = await import("../src/gas.js");

const ORACLE = "0x420000000000000000000000000000000000000F";
const TO = "0x000000000000000000000000000000000000bEEF";
const price = { usd: 2000 };
const tx = { to: TO, data: "0x", value: 5n };

/** A node whose GasPriceOracle answers `l1` (a function throws or returns), recording what it was asked. */
function node(l1) {
  const asked = [];
  const c = {
    pub: {
      readContract: async (call) => {
        asked.push(call);
        return typeof l1 === "function" ? l1() : l1;
      },
    },
  };
  return { c, asked };
}
const estimate = (chain, c, more = {}) => gasEstimate({ chain, gas: 21_000n, maxFeePerGas: 1_000_000_000n, c, price, tx, ...more });
const refusesCap = (fn, text) => assert.rejects(async () => fn(), (e) => e.refusals[0].rule === "max_gas_usd_per_tx" && text.test(e.refusals[0].message ?? e.message));

test("Base and Optimism: the estimate is execution plus the L1 data fee the oracle quotes for the unsigned transaction", async () => {
  for (const chain of ["base", "optimism"]) {
    const { c, asked } = node(9_000_000_000_000n);
    const e = await estimate(chain, c);
    assert.deepEqual(e, { native: "0.00003", symbol: "ETH", usd: 0.06, execution_native: "0.000021", execution_usd: 0.042, l1_data_fee: "0.000009" });
    assert.equal(asked.length, 1);
    assert.equal(asked[0].address, ORACLE);
    assert.equal(asked[0].functionName, "getL1Fee");
    const sent = parseTransaction(asked[0].args[0]);
    assert.equal(sent.chainId, chain === "base" ? 8453 : 10);
    assert.equal(getAddress(sent.to), getAddress(TO));
    assert.equal(sent.value, 5n);
    assert.equal(sent.r, undefined, "unsigned");
    assert.match(gasLine(e, chain), /at most 0\.00003 ETH, about \$0\.06, with the L1 data fee \(0\.000009 ETH\) as quoted now\. It is not counted in your USD limits\./);
    // the execution part alone is under this cap; the total is not
    await refusesCap(() => assertEstimateUnderCap(e, chain, { max_gas_usd_per_tx: 0.05 }), /./);
    assertEstimateUnderCap(e, chain, { max_gas_usd_per_tx: 0.06 });
  }
});

test("an L1 data fee that cannot be read is unknown, never 0: a set cap refuses, and with no cap the line says it was not read", async () => {
  const failures = [
    () => {
      throw new Error("rpc down");
    },
    undefined,
    "0",
    -1n,
  ];
  for (const bad of failures) {
    const e = await estimate("base", node(bad).c);
    assert.equal(e.l1_data_fee, null);
    assert.equal(e.native, null);
    assert.equal(e.usd, null);
    assert.equal(e.execution_native, "0.000021");
    assert.match(gasLine(e, "base"), /for execution, about \$0\.042\. The L1 data fee was not read, so the total is unknown\./);
    assert.throws(() => assertEstimateUnderCap(e, "base", { max_gas_usd_per_tx: 100 }), (err) => err.refusals[0].rule === "max_gas_usd_per_tx" && /L1 data fee on Base could not be read/.test(JSON.stringify(err.refusals[0])));
    assertEstimateUnderCap(e, "base", {});
  }
  // no transaction to quote it for: the same
  assert.equal((await estimate("base", node(1n).c, { tx: undefined })).usd, null);
  // a quote of zero is the oracle's answer, not a failed read
  assert.equal((await estimate("base", node(0n).c)).l1_data_fee, "0");
});

test("the signing step reads the fee for the prepared transaction and holds the total to the cap", async () => {
  const prepared = { to: TO, data: "0x", value: 1n, nonce: 7, gas: 21_000n, maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1n };
  const { c, asked } = node(9_000_000_000_000n);
  const deps = { policy: { max_gas_usd_per_tx: 0.05 }, oraclePrice: async () => price };
  await refusesCap(() => assertPreparedUnderCap({ chain: "base", prepared, c, purpose: "send" }, deps), /./);
  assert.equal(parseTransaction(asked[0].args[0]).nonce, 7);
  await assertPreparedUnderCap({ chain: "base", prepared, c, purpose: "send" }, { ...deps, policy: { max_gas_usd_per_tx: 0.07 } });
  // with no cap nothing is read at all
  const quiet = node(1n);
  await assertPreparedUnderCap({ chain: "base", prepared, c: quiet.c, purpose: "send" }, { policy: {} });
  assert.equal(quiet.asked.length, 0);
});

test("under a cap, only the cleanup reset (`<job>:reset`) is let through: the approval of 0 before a new one is held", async () => {
  const prepared = { to: TO, data: "0x", value: 0n, nonce: 7, gas: 60_000n, maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1n };
  const deps = { policy: { max_gas_usd_per_tx: 0.000001 }, oraclePrice: async () => price };
  const approveZero = (requestId) => assertPreparedUnderCap({ chain: "ethereum", prepared, c: node(1n).c, purpose: "evm_approve_exact", expect: { amountUnits: 0n }, requestId }, deps);
  await approveZero("job:reset");
  await refusesCap(() => approveZero("job:zero"), /./);
  await refusesCap(() => approveZero(undefined), /./);
});

test("chains without an L1 data fee are unchanged: no oracle read, the same three fields", async () => {
  for (const chain of ["ethereum", "arbitrum", "polygon", "bnb"]) {
    const { c, asked } = node(9_000_000_000_000n);
    const e = await estimate(chain, c);
    assert.deepEqual(Object.keys(e), ["native", "symbol", "usd"], chain);
    assert.equal(e.native, "0.000021", chain);
    assert.equal(asked.length, 0, chain);
  }
});

// ------------------------------------------------------------------ Polygon's token-style address for POL

const POL_ADDRESS = "0x0000000000000000000000000000000000001010";

test("on Polygon, and only there, POL's token-style address is the native coin", async () => {
  const { resolveEvmAsset } = await import("../src/send/evm.js");
  const { resolveBaseToken } = await import("../src/swap/evm.js");
  // A client that fails on any read: a major needs none.
  const blind = { pub: { getCode: async () => assert.fail("read"), readContract: async () => assert.fail("read") } };
  const named = await resolveEvmAsset("polygon", "POL", { c: blind });
  for (const raw of [POL_ADDRESS, ` ${POL_ADDRESS} `]) assert.deepEqual(await resolveEvmAsset("polygon", raw, { c: blind }), named);
  assert.deepEqual({ kind: named.kind, symbol: named.symbol, address: named.address, id: named.id, decimals: named.decimals }, { kind: "native", symbol: "POL", address: null, id: "POL", decimals: 18 });
  for (const chain of ["base", "bnb", "arbitrum", "ethereum", "optimism"]) {
    const empty = { pub: { getCode: async () => "0x" } };
    await assert.rejects(resolveBaseToken(POL_ADDRESS, { chain, c: empty }), /./, `${chain}: it is just an address there`);
  }
});
