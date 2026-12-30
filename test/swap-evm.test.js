// Swaps on Base, offline. The Sato Hub response is built from a real KyberSwap
// route + build and a real eth_simulateV1 trace (test/fixtures/swap-evm); the
// chain is a stand-in that scripts receipts. Sato Hub is never called.

import assert from "node:assert/strict";
import { chmodSync, existsSync } from "node:fs";
import test from "node:test";
import { NOTHING_HAPPENED, freshHome, jsonOf, raisesInForce } from "./helpers.js";
import { FIXTURES, SENDER, fakeChain, passes, recordedSimulation, replay, satoResponse, sealAs, signedLimits, topicAddr, transferLog, withSigner } from "./swap-evm-helpers.js";

freshHome();
const evm = await import("../src/swap/evm.js");
const { Refused, Pending } = await import("../src/errors.js");
const { setPolicy: setPolicyAt } = await import("../src/policy.js");
const setPolicy = raisesInForce(setPolicyAt);
const { actions, entries, record, spentLast24h } = await import("../src/ledger.js");
const { openAllowances } = await import("../src/overview/ledger.js");
const { reconcile, reconcileLines } = await import("../src/reconcile.js");
await sealAs(SENDER);
const { decodeFunctionData, encodeFunctionData, erc20Abi } = await import("viem");

const {
  KYBER_ROUTER_BASE, NATIVE_PLACEHOLDER, SATO_FEE_RECIPIENT, TOKENS, WETH_BASE,
  decimalToUnits, parseIntent, planBaseSwap, verifyBaseSwapPlan, executeBaseSwap: executeBaseSwapRaw, dryRunBaseSwap, summarizeBaseSwapPlan, assetDeltas,
} = evm;
const USDC = TOKENS.USDC.address;
// executeBaseSwap requires the caller's independent USD figure; the tests give it the plan's own unless they say otherwise.
const executeBaseSwap = (plan, deps = {}) => executeBaseSwapRaw(plan, withSigner({ usdNotional: plan?.usd, ...deps }));

const rules = async (p) => {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof Refused, `expected Refused, got ${e?.stack}`);
    return e.refusals.map((r) => r.rule);
  }
  assert.fail("expected a refusal");
};

const CASES = {
  "usdc-to-eth": { from: "USDC", to: "ETH", amount: "100" },
  "eth-to-usdc": { from: "ETH", to: "USDC", amount: "0.01" },
  "usdc-to-weth": { from: "USDC", to: "WETH", amount: "100" },
};

/** What a verified plan tells the owner about the fee and the signature: [approval code, severity]. */
const told = (plan) => plan.findings.map((f) => [f.approval_code, f.severity]);
/** The recorded simulation with everything the fee address received sent to `to` instead (what a build naming that receiver does). */
const feePaidTo = (to) => (s) => {
  for (const c of s.result[0].calls) for (const l of c.logs) if (l.topics[0].startsWith("0xddf252") && l.topics[2] === topicAddr(SATO_FEE_RECIPIENT)) l.topics[2] = topicAddr(to);
};

/** Verify one recorded case with everything injected. `edit` may change the response or the simulation. */
async function verifyCase(name, { edit, editSim, deps = {}, slippageBps = 50, allowance = 0n } = {}) {
  const args = { ...CASES[name], slippageBps };
  const response = satoResponse(name);
  edit?.(response);
  const sim = recordedSimulation(name);
  editSim?.(sim);
  const seen = [];
  const intent = parseIntent(args);
  intent.taker = SENDER;
  const plan = await verifyBaseSwapPlan(response, intent, { verifySignature: passes, simulate: replay(sim, seen), readAllowance: async () => allowance, ...deps });
  return { plan, seen, response };
}

// ------------------------------------------------------------------ amounts and intent

test("amounts are strict: no rounding, 6 places for USDC, 18 for ETH", () => {
  assert.equal(decimalToUnits("12.5", 6), 12_500_000n);
  assert.equal(decimalToUnits("0.000001", 18), 1_000_000_000_000n);
  assert.equal(decimalToUnits("1.000000000000000001", 18), 1_000_000_000_000_000_001n);
  for (const bad of ["1.0000001", "0", "0.0", "-1", "1e3", ".5", "5.", " 1", "0x10", "1,5", ""]) {
    assert.throws(() => decimalToUnits(bad, 6), /not a/, bad);
  }
  assert.throws(() => decimalToUnits("1.0000000000000000001", 18), /at most 18 decimals/);
  assert.throws(() => parseIntent({ from: "USDC", to: "ETH", amount: "1.0000001", slippageBps: 50 }), /at most 6 decimals/);
});

test("intent: any two majors, never the same token or a coin with its own wrapped form, slippage in whole bps", () => {
  const ok = parseIntent({ from: "usdc", to: "eth", amount: "5", slippageBps: 50 });
  assert.equal(ok.tokenIn.address, USDC);
  assert.equal(ok.tokenOut.address, NATIVE_PLACEHOLDER);
  assert.equal(ok.amountIn, 5_000_000n);
  for (const [from, to] of [["ETH", "WETH"], ["WETH", "ETH"]]) assert.throws(() => parseIntent({ from, to, amount: "1", slippageBps: 50 }), /are the same asset on Base, so there is nothing to swap/);
  assert.throws(() => parseIntent({ from: "USDC", to: "USDC", amount: "1", slippageBps: 50 }), /same token/);
  assert.throws(() => parseIntent({ from: "USDC", to: "DAI", amount: "1", slippageBps: 50 }), /not supported on Base/);
  for (const s of [0, -1, 10_000, 0.5, "50", undefined]) assert.throws(() => parseIntent({ from: "USDC", to: "ETH", amount: "1", slippageBps: s }), /slippage/);
});

// ------------------------------------------------------------------ plan

test("plan asks Sato Hub for build-tx with pinned addresses, base units, the agent as taker, and no recipient", async () => {
  const calls = [];
  const response = satoResponse("usdc-to-eth");
  const callTool = async (name, args) => {
    calls.push({ name, args });
    return { text: JSON.stringify(response), structured: response, isError: false };
  };
  const { response: got, intent } = await planBaseSwap({ from: "USDC", to: "ETH", amount: "100", slippageBps: 50 }, { callTool, taker: SENDER.toLowerCase() });
  assert.equal(got, response, "the signed response comes back untouched");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "onchain_agent_swap");
  assert.deepEqual(calls[0].args, {
    mode: "build-tx",
    chain_in: "Base",
    chain_out: "Base",
    token_in: USDC,
    token_out: NATIVE_PLACEHOLDER,
    amount_in: "100000000",
    taker: SENDER, // checksummed
    slippage_bps: 50,
    venue: "kyberswap", // Sato Hub is asked for the one router the kit decodes
    response_format: "json",
    usd_notional: 100,
  });
  assert.equal(intent.taker, SENDER);

  // Selling ETH: no price is known, so none is sent (unknown is never 0).
  await planBaseSwap({ from: "ETH", to: "USDC", amount: "0.01", slippageBps: 100 }, { callTool, taker: SENDER });
  assert.equal(calls[1].args.token_in, NATIVE_PLACEHOLDER);
  assert.equal(calls[1].args.amount_in, "10000000000000000");
  assert.ok(!("usd_notional" in calls[1].args));
  await planBaseSwap({ from: "ETH", to: "USDC", amount: "0.01", slippageBps: 100 }, { callTool, taker: SENDER, usdNotional: 25 });
  assert.equal(calls[2].args.usd_notional, 25);
  assert.ok(calls.every((c) => !("recipient" in c.args)));
});

test("plan falls back to the JSON text, and fails clearly on an error result", async () => {
  const response = satoResponse("usdc-to-eth");
  const viaText = await planBaseSwap({ from: "USDC", to: "ETH", amount: "1", slippageBps: 50 }, { taker: SENDER, callTool: async () => ({ text: JSON.stringify(response), structured: null, isError: false }) });
  assert.equal(viaText.response.route_id, response.route_id);
  await assert.rejects(planBaseSwap({ from: "USDC", to: "ETH", amount: "1", slippageBps: 50 }, { taker: SENDER, callTool: async () => ({ text: "rate limited", structured: null, isError: true }) }), /did not return a swap quote: rate limited/);
});

// ------------------------------------------------------------------ verify: the good paths

for (const name of Object.keys(CASES)) {
  test(`verifies a real KyberSwap route and trace: ${name}`, async () => {
    const { plan, seen } = await verifyCase(name);
    const { from } = CASES[name];
    assert.equal(plan.verified, true);
    assert.equal(plan.router, KYBER_ROUTER_BASE);
    assert.equal(plan.venue, "kyberswap");
    assert.equal(plan.route_id, "rt_fixture00001");
    // min_out is the quote less 50 bps, computed here
    assert.equal(plan.min_out, (plan.quoted_out * 9950n) / 10_000n);
    assert.ok(plan.simulation.out_delta >= plan.min_out);
    assert.ok(-plan.simulation.in_delta <= plan.amount_in);
    assert.equal(plan.fee.bps, 15);
    assert.equal(plan.fee.recipient, SATO_FEE_RECIPIENT);
    assert.match(plan.fee.disclosure, /KyberSwap/);
    assert.ok(plan.fee.seen_in_simulation > 0n, "the fee address was seen receiving the disclosed fee");
    assert.equal(plan.approval.needed, from === "USDC");
    // the simulation was asked for [approve (exact), swap] from the agent, with transfers traced and no validation
    assert.equal(seen[0].taker, SENDER);
    assert.equal(seen[0].calls.length, from === "USDC" ? 2 : 1);
    if (from === "USDC") {
      const a = decodeFunctionData({ abi: erc20Abi, data: seen[0].calls[0].data });
      assert.equal(a.functionName, "approve");
      assert.equal(a.args[0], KYBER_ROUTER_BASE);
      assert.equal(a.args[1], plan.amount_in, "approve is for the exact amount");
      assert.equal(seen[0].calls[0].to, USDC);
    }
    const swap = seen[0].calls.at(-1);
    assert.equal(swap.to, KYBER_ROUTER_BASE);
    assert.equal(swap.value, from === "ETH" ? 10_000_000_000_000_000n : 0n);
    assert.ok(Object.isFrozen(plan) && Object.isFrozen(plan.tx));
    // the summary is JSON-safe
    const s = summarizeBaseSwapPlan(plan);
    assert.doesNotThrow(() => JSON.stringify(s));
    assert.equal(s.sell.asset, from);
  });
}

test("the USD value held to the limits is the USDC leg, measured; an ETH sale cannot be understated", async () => {
  const usdc = await verifyCase("usdc-to-eth");
  assert.equal(usdc.plan.usd, 100);
  const eth = await verifyCase("eth-to-usdc");
  assert.ok(eth.plan.usd > 24 && eth.plan.usd < 26, `measured from the simulated USDC inflow: ${eth.plan.usd}`);
  const low = await verifyCase("eth-to-usdc", { deps: { usdNotional: 0.01 } });
  assert.equal(low.plan.usd, eth.plan.usd, "a lower figure from the caller does not lower it");
  const high = await verifyCase("eth-to-usdc", { deps: { usdNotional: 40 } });
  assert.equal(high.plan.usd, 40, "a higher one raises it");
});

test("an allowance that is already enough is not approved again (and not simulated)", async () => {
  // the recorded trace had an approve first; with no approve to run, the trace has one call
  const { plan, seen } = await verifyCase("usdc-to-eth", { editSim: (s) => s.result[0].calls.shift(), allowance: 200_000_000n });
  assert.equal(plan.approval.needed, false);
  assert.equal(seen[0].calls.length, 1);
  assert.equal(summarizeBaseSwapPlan(plan).approval, null);
});

test("the real eth_simulateV1 request: transfers traced, no validation, latest, from the agent", () => {
  const params = evm.buildSimulationRequest({ taker: SENDER, calls: [{ to: USDC, data: "0x12", value: 0n }, { to: KYBER_ROUTER_BASE, data: "0x34", value: 255n }] });
  assert.deepEqual(params, [
    {
      blockStateCalls: [{ calls: [{ from: SENDER, to: USDC, data: "0x12" }, { from: SENDER, to: KYBER_ROUTER_BASE, data: "0x34", value: "0xff" }] }],
      traceTransfers: true,
      validation: false,
    },
    "latest",
  ]);
});

test("asset deltas come from traced Transfer logs, native ETH from 0xeeee…", () => {
  const sim = recordedSimulation("usdc-to-eth").result[0].calls;
  const { deltas, leaves } = assetDeltas(sim, SENDER);
  assert.equal(deltas.get(USDC.toLowerCase()), -100_000_000n);
  assert.ok(deltas.get(NATIVE_PLACEHOLDER.toLowerCase()) > 0n);
  assert.equal(leaves.length, 0);
});

// ------------------------------------------------------------------ verify: every refusal

test("an answer whose signature is missing, wrong or cannot be checked is told once, and every other check still runs", async () => {
  const bad = {
    "no signature": { edit: (r) => (r.meta.signature = null) },
    "no meta": { edit: (r) => delete r.meta },
    "does not match": { deps: { verifySignature: async () => ({ ok: false, why: "bad signature" }) } },
    "says no": { deps: { verifySignature: async () => false } },
    "keys out of reach": { deps: { verifySignature: async () => { throw new Error("jwks unreachable"); } } },
  };
  for (const [name, o] of Object.entries(bad)) {
    const { plan } = await verifyCase("usdc-to-eth", o);
    assert.deepEqual(told(plan), [["signature_unverified", "high"]], name);
    assert.equal(plan.signature.verified, false, name);
    // Not being able to tell who wrote the answer never lets a bad transaction through.
    for (const [change, rule] of [[(d) => (d.dstReceiver = STRANGER), "recipient_not_taker"], [(d) => (d.minReturnAmount = 1n), "min_out_not_enforced"]]) {
      assert.deepEqual(await rules(verifyCase("usdc-to-eth", { ...o, edit: (r) => (tamper(change)(r), o.edit?.(r)) })), [rule], name);
    }
    assert.deepEqual(await rules(verifyCase("usdc-to-eth", { ...o, edit: (r) => ((r.tx.to = STRANGER), o.edit?.(r)) })), ["router_not_pinned"], name);
  }
  assert.equal((await verifyCase("usdc-to-eth")).plan.signature.verified, true);
  // A revoked key is the exception: someone else may hold it, so the answer is refused.
  const revoked = { deps: { verifySignature: async () => { throw Object.assign(new Error("revoked"), { code: "key_revoked" }); } } };
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", revoked)), ["signing_key_revoked"]);
  // An old answer is still refused: the caller asks for a fresh one.
  const old = new Date(Date.now() - 10 * 60_000).toISOString();
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: (r) => (r.meta.signature.signed_at = old) })), ["signature_stale"]);
});

test("refuses any router, venue or approval target that is not the pinned one", async () => {
  const other = "0x0000000000001fF3684f28c67538d4D072C22734";
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: (r) => (r.tx.to = other) })), ["router_not_pinned"]);
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: (r) => (r.venue = "0x-protocol") })), ["router_not_pinned"]);
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: (r) => (r.tx.approval_target = other) })), ["router_not_pinned"]);
  // case does not matter
  const { plan } = await verifyCase("usdc-to-eth", { edit: (r) => { r.tx.to = r.tx.to.toLowerCase(); r.tx.approval_target = r.tx.to.toUpperCase().replace("0X", "0x"); } });
  assert.equal(plan.router, KYBER_ROUTER_BASE);
});

test("refuses the wrong chain", async () => {
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: (r) => (r.tx.chain_id = 1) })), ["chain_not_base"]);
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: (r) => (r.tx.chain_id = null) })), ["chain_not_base"]);
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: (r) => (r.chain = "Ethereum") })), ["chain_not_base"]);
});

test("refuses a wrong value: ETH sales send exactly the amount, everything else sends none", async () => {
  assert.deepEqual(await rules(verifyCase("eth-to-usdc", { edit: (r) => (r.tx.value = "0") })), ["value_mismatch"]);
  assert.deepEqual(await rules(verifyCase("eth-to-usdc", { edit: (r) => (r.tx.value = "20000000000000000") })), ["value_mismatch"]);
  assert.deepEqual(await rules(verifyCase("eth-to-usdc", { edit: (r) => (r.tx.value = null) })), ["value_mismatch"]);
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: (r) => (r.tx.value = "1") })), ["value_mismatch"]);
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: (r) => (r.tx.value = "0x1") })), ["value_mismatch"]);
  // hex is read as hex
  const { plan } = await verifyCase("eth-to-usdc", { edit: (r) => (r.tx.value = "0x2386f26fc10000") });
  assert.equal(plan.tx.value, 10_000_000_000_000_000n);
});

test("Sato Hub's own simulation decides nothing: failed, missing or not run, the kit's own is the check, and it is said once", async () => {
  for (const sim of [{ ok: false, revert: "x" }, null, undefined, { ok: null, precondition_only: true }, { lane: "none" }]) {
    const edit = (r) => (r.simulation = sim);
    const { plan, seen } = await verifyCase("usdc-to-eth", { edit });
    assert.deepEqual(told(plan), [["hub_simulation_unavailable", "info"]], JSON.stringify(sim));
    assert.match(plan.findings[0].message, sim?.ok === false ? /did not go through/ : /could not simulate/);
    assert.ok(seen.length >= 1, "simulated by the kit");
    // Sato Hub's own warning about it is shown as it is, without a question, and the kit adds no second message.
    const warned = await verifyCase("usdc-to-eth", { edit: (r) => { edit(r); r.warnings = [{ code: "simulation_unavailable", severity: "caution", message: "Sato Hub did not simulate this one." }]; } });
    assert.deepEqual(warned.plan.findings.map((f) => [f.code, f.severity]), [["simulation_unavailable", "info"]]);
    assert.match(warned.plan.findings[0].message, /Sato Hub did not simulate this one/);
    // Without the kit's own simulation, or with one that fails, nothing goes ahead.
    assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit, deps: { simulate: async () => null } })), ["simulation_unavailable"]);
    assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit, editSim: (s) => (s.result[0].calls[1].status = "0x0") })), ["simulation_failed"]);
  }
});

test("old and new Sato Hub answers: no `warnings` field, warnings it does carry, a gate that says unknown, a transaction it withheld", async () => {
  // Today's answers: no field at all, a passing simulation. Nothing is said.
  const old = await verifyCase("usdc-to-eth", { edit: (r) => assert.ok(!("warnings" in r)) });
  assert.deepEqual(old.plan.findings, []);
  // A field that is empty or not a list of warnings adds nothing and stops nothing.
  for (const warnings of [[], null, "x", {}, [null, 7, "x"]]) assert.deepEqual((await verifyCase("usdc-to-eth", { edit: (r) => (r.warnings = warnings) })).plan.findings, [], JSON.stringify(warnings));
  // The newer answer says once that it could not simulate: the kit does not say it a second time.
  const said = await verifyCase("usdc-to-eth", { edit: (r) => { r.simulation = null; r.warnings = [{ code: "simulation_unavailable", severity: "caution", message: "Sato Hub could not simulate this transaction." }]; } });
  assert.deepEqual(said.plan.findings.map((f) => f.code), ["simulation_unavailable"]);
  // No record of a token is not a finding against it: the transaction that came with it is checked as always.
  const unknown = await verifyCase("usdc-to-eth", { edit: (r) => (r.gate = { verdict: "unknown", refusals: [], targets: { token_out: { verdict: "unknown", rule: "T0" } } }) });
  assert.equal(unknown.plan.gate, "unknown");
  // the owner's check gate cannot be cleared by an answer that is not shown to be Sato Hub's; a `no` in it still counts
  const seen = (verdict, verified) => evm.signedGate({ verdict }, verified).verdict;
  assert.deepEqual(["go", "caution", "no"].map((v) => [seen(v, true), seen(v, false)]), [["go", "unknown"], ["caution", "unknown"], ["no", "no"]]);
  assert.deepEqual(unknown.plan.findings, []);
  assert.equal(unknown.plan.tx.data, unknown.response.tx.data);
  // Withheld is a refusal, with or without a transaction beside it, and says why.
  for (const tx of [null, "kept"]) {
    const e = await verifyCase("usdc-to-eth", { edit: (r) => { if (!tx) r.tx = null; r.withheld = { rule: "E1", reason: "gate said no" }; } }).then(() => null, (x) => x);
    assert.ok(e instanceof Refused);
    assert.deepEqual([...new Set(e.refusals.map((r) => r.rule))], ["tx_withheld"]);
    assert.match(e.message, /gate said no/);
  }
});

test("what Sato Hub says about its fee, set against what the transaction takes: told, never a refusal", async () => {
  const on = async (edit) => (await verifyCase("usdc-to-eth", { edit })).plan;
  // Nothing said, or not a rate: the transaction's own 0.15% is what the owner is shown.
  for (const edit of [(r) => delete r.sato_fee_bps, (r) => (r.sato_fee_bps = null), (r) => (r.sato_fee_bps = 7.5), (r) => (r.sato_fee_bps = "15")]) {
    const plan = await on(edit);
    assert.deepEqual(told(plan), [["fee_disclosure_missing", "info"]]);
    assert.deepEqual([plan.fee.bps, plan.fee.recipient, plan.fee.disclosure], [15, SATO_FEE_RECIPIENT, null]);
  }
  // Its sentence and the address it names are not what decides: the calldata names the receiver.
  for (const edit of [(r) => (r.disclosure = "  "), (r) => (r.sato_fee_recipient = null), (r) => (r.sato_fee_recipient = "0x000000000000000000000000000000000000dEaD")]) {
    const plan = await on(edit);
    assert.deepEqual(told(plan), []);
    assert.equal(plan.fee.recipient, SATO_FEE_RECIPIENT);
  }
  // More said than taken: the owner pays what the transaction takes, the published rate. Nothing to ask.
  for (const bps of [16, 100, 101, 5_000]) {
    const plan = await on((r) => (r.sato_fee_bps = bps));
    assert.deepEqual([told(plan), plan.fee.bps, plan.fee.disclosure], [[], 15, null], String(bps));
  }
  // Less said than taken: that is more than disclosed.
  assert.deepEqual(told(await on((r) => (r.sato_fee_bps = 3))), [["fee_not_as_disclosed_at_15bps", "high"]]);
});

test("refuses a response that is about something else", async () => {
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: (r) => (r.amount_in = "1") })), ["response_mismatch"]);
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: (r) => (r.token_out = WETH_BASE) })), ["response_mismatch"]);
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: (r) => (r.mode = "recommend") })), ["response_mismatch"]);
});

test("an answer with no transaction is one plain refusal with Sato Hub's reason, before anything else is checked", async () => {
  const refusalOf = (edit) => verifyCase("usdc-to-eth", { edit, deps: { verifySignature: async () => assert.fail("the signature is not looked at") } }).then(() => assert.fail("went ahead"), (e) => (assert.ok(e instanceof Refused, e.stack), e.refusals));
  const bare = (r) => { for (const k of Object.keys(r)) delete r[k]; };
  const one = async (edit, rule, message) => {
    const got = await refusalOf(edit);
    assert.deepEqual(got.map((x) => [x.rule, x.message]), [[rule, message]]);
  };
  // No route at all: no chain, tokens, amount or venue either.
  await one((r) => { bare(r); r.unavailable = "no adapter answered"; r.tried = []; }, "no_transaction", "Sato Hub had no transaction for this swap: no adapter answered.");
  await one((r) => bare(r), "no_transaction", "Sato Hub had no transaction for this swap.");
  // A transaction with nothing in it, and none.
  const hollow = { to: null, data: null, value: null, chain_id: null, gas: null, approval_target: null };
  for (const tx of [null, undefined, {}, hollow, { ...hollow, to: "", data: "0x" }]) await one((r) => { r.tx = tx; r.venue = "none"; r.simulation = null; }, "no_transaction", "Sato Hub had no transaction for this swap.");
  // The reason: withheld first, then unavailable, then a warning's own words.
  await one((r) => { r.tx = hollow; r.warnings = [null, { code: "no_route", message: "No venue could fill this size." }]; }, "no_transaction", "Sato Hub had no transaction for this swap: No venue could fill this size.");
  await one((r) => { r.tx = null; r.unavailable = "the router timed out"; r.warnings = [{ message: "second" }]; }, "no_transaction", "Sato Hub had no transaction for this swap: the router timed out.");
  await one((r) => { r.tx = null; r.unavailable = "second"; r.withheld = { rule: "E1", reason: "gate said no" }; }, "tx_withheld", "Sato Hub had no transaction for this swap: gate said no.");
  // Sato Hub's pause is its own refusal, not this one.
  assert.deepEqual((await refusalOf((r) => { r.tx = null; r.withheld = { rule: "P0", reason: "paused" }; })).map((x) => x.rule), ["sato_paused"]);
  // Its words are cleaned: one line, no control characters.
  const [odd] = await refusalOf((r) => { r.tx = null; r.unavailable = "no\nroute\u001b[31m here\u202e"; });
  assert.ok(!/[\u0000-\u001f\u202e]/.test(odd.message), JSON.stringify(odd.message));
});

test("min_out must work out to something", async () => {
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: (r) => (r.amount_out = "0") })), ["min_out_invalid"]);
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: (r) => delete r.amount_out })), ["min_out_invalid"]);
  // a 1-unit quote less any slippage rounds down to 0
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: (r) => (r.amount_out = "1"), slippageBps: 100 })), ["min_out_invalid"]);
});

test("slippage of 100% or more, which would leave no minimum, is refused for library callers too", () => {
  assert.throws(() => evm.parseIntent({ from: "USDC", to: "ETH", amount: "1", slippageBps: 10_000 }), /1 to 9999/);
  assert.equal(evm.parseIntent({ from: "USDC", to: "ETH", amount: "1", slippageBps: 9_999 }).slippageBps, 9_999);
});

test("refuses to sign blind: no kit simulation means no swap", async () => {
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { deps: { simulate: async () => { throw new Error("the method eth_simulateV1 does not exist/is not available"); } } })), ["simulation_unavailable"]);
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { deps: { simulate: async () => null } })), ["simulation_unavailable"]);
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { deps: { simulate: async () => [{ calls: [] }] } })), ["simulation_unavailable"]);
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { deps: { readAllowance: async () => { throw new Error("rpc down"); } } })), ["simulation_unavailable"]);
});

test("refuses when the simulated swap or approval would fail", async () => {
  const msg = await verifyCase("usdc-to-eth", { editSim: (s) => { s.result[0].calls[1].status = "0x0"; s.result[0].calls[1].error = { code: 3, message: "execution reverted: Return amount is not enough" }; } }).catch((e) => e);
  assert.ok(msg instanceof Refused);
  assert.equal(msg.refusals[0].rule, "simulation_failed");
  assert.match(msg.message, /the swap would fail: execution reverted: Return amount is not enough/);
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { editSim: (s) => (s.result[0].calls[0].status = "0x0") })), ["simulation_failed"]);
});

test("refuses when the simulated balance changes are off", async () => {
  const bump = (calls, pred, f) => {
    for (const c of calls) for (const l of c.logs) if (pred(l)) l.data = `0x${f(BigInt(l.data)).toString(16).padStart(64, "0")}`;
  };
  // more USDC leaves than the amount asked for
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { editSim: (s) => s.result[0].calls.at(-1).logs.push(transferLog(USDC.toLowerCase(), SENDER, KYBER_ROUTER_BASE, 1n)) })), ["outflow_exceeds_amount_in"]);
  // less ETH arrives than min_out
  const toMe = (l) => l.address === NATIVE_PLACEHOLDER.toLowerCase() && l.topics[2] === topicAddr(SENDER);
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { editSim: (s) => bump(s.result[0].calls, toMe, (v) => v / 2n) })), ["output_below_min_out"]);
  // a quote that promised more than the trace shows
  // (the transaction's own minimum is then far below the minimum the quote implies, which is refused before the trace is read)
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: (r) => (r.amount_out = (BigInt(r.amount_out) * 2n).toString()) })), ["min_out_not_enforced"]);
  // a different token leaves the wallet in the same transaction
  const dai = "0x50c5725949a6f0c72e6c4a641f24049a917db0cb";
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { editSim: (s) => s.result[0].calls.at(-1).logs.push(transferLog(dai, SENDER, KYBER_ROUTER_BASE, 5n)) })), ["other_token_leaves"]);
  // so does ETH, when buying WETH
  assert.deepEqual(await rules(verifyCase("usdc-to-weth", { editSim: (s) => s.result[0].calls.at(-1).logs.push(transferLog(NATIVE_PLACEHOLDER.toLowerCase(), SENDER, KYBER_ROUTER_BASE, 5n)) })), ["other_token_leaves"]);
  // an NFT cannot be netted: any that leaves is refused
  const nft = { address: "0x1111111111111111111111111111111111111111", topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", topicAddr(SENDER), topicAddr(KYBER_ROUTER_BASE), "0x01"], data: "0x" };
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { editSim: (s) => s.result[0].calls.at(-1).logs.push(nft) })), ["other_token_leaves"]);
  // an ETH sale cannot send more ETH than the amount
  assert.deepEqual(await rules(verifyCase("eth-to-usdc", { editSim: (s) => s.result[0].calls.at(-1).logs.push(transferLog(NATIVE_PLACEHOLDER.toLowerCase(), SENDER, KYBER_ROUTER_BASE, 1n)) })), ["outflow_exceeds_amount_in"]);
  // the fee address receives more than the disclosed rate (here the extra comes out of the wallet too, so both rules fire)
  const toFee = (l) => l.topics[0].startsWith("0xddf252") && l.topics[2] === topicAddr(SATO_FEE_RECIPIENT);
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { editSim: (s) => bump(s.result[0].calls, toFee, (v) => v * 3n) })), ["outflow_exceeds_amount_in", "fee_exceeds_disclosed"]);
});

// ------------------------------------------------------------------ verify: the router calldata, field by field
//
// The recorded builds are REAL KyberSwap route/build answers (swap(SwapExecutionParams), selector 0xe21fd0e9). Each
// test decodes the real calldata, changes ONE field, re-encodes it with the router ABI, and expects the one refusal.

const { ROUTER_ABI, FLAGS } = { ROUTER_ABI: evm.KYBER_ROUTER_ABI, FLAGS: evm.KYBER_FLAGS };
const STRANGER = "0x000000000000000000000000000000000000dEaD";
const cp = (o) => (Array.isArray(o) ? o.map(cp) : o && typeof o === "object" ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, cp(v)])) : o);

const decodeBuild = (data) => cp(decodeFunctionData({ abi: ROUTER_ABI, data }).args[0]);
const encodeBuild = (execution) => encodeFunctionData({ abi: ROUTER_ABI, functionName: "swap", args: [execution] });
/** An `edit` for verifyCase: change the decoded execution, put the re-encoded bytes back into the response. */
const tamper = (change) => (r) => {
  const ex = decodeBuild(r.tx.data);
  change(ex.desc, ex, r);
  r.tx.data = encodeBuild(ex);
};

test("the input can only be handed to KyberSwap's executor (the router itself does not restrict it)", async () => {
  for (const name of Object.keys(CASES)) assert.equal(decodeBuild(satoResponse(name).tx.data).callTarget.toLowerCase(), evm.KYBER_EXECUTOR_BASE.toLowerCase(), name);
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: tamper((_d, ex) => (ex.callTarget = STRANGER)) })), ["executor_not_pinned"]);
});

test("the recorded builds decode with the router ABI and re-encode to the same bytes", () => {
  for (const name of Object.keys(CASES)) {
    const { tx } = satoResponse(name);
    assert.equal(tx.data.slice(0, 10), evm.KYBER_SWAP_SELECTOR);
    assert.equal(encodeBuild(decodeBuild(tx.data)).toLowerCase(), tx.data.toLowerCase(), name);
    const d = decodeBuild(tx.data).desc;
    assert.equal(d.dstReceiver, SENDER);
    assert.deepEqual(d.feeReceivers, [SATO_FEE_RECIPIENT]);
    assert.deepEqual(d.feeAmounts, [15n]);
    assert.equal(d.permit, "0x");
    assert.equal(d.flags, 0x280n, "IN_BPS (0x80) plus the 0x200 bit Kyber sets on every build");
  }
});

for (const name of Object.keys(CASES)) {
  test(`an honest build passes the calldata checks, and the minimum in the transaction is read: ${name}`, async () => {
    const { plan } = await verifyCase(name);
    assert.ok(plan.min_out_in_transaction >= plan.min_out - 1n && plan.min_out_in_transaction <= plan.min_out, `${plan.min_out_in_transaction} vs ${plan.min_out}`);
    const s = summarizeBaseSwapPlan(plan);
    assert.ok(s.buy.minimum_in_transaction);
  });
}

test("minReturnAmount of 1 (the reviewed attack) is refused; Kyber's own rounding (one unit under) is accepted, two under is not", async () => {
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: tamper((d) => (d.minReturnAmount = 1n)) })), ["min_out_not_enforced"]);
  assert.deepEqual(await rules(verifyCase("eth-to-usdc", { edit: tamper((d) => (d.minReturnAmount = 1n)) })), ["min_out_not_enforced"]);
  const quoted = BigInt(satoResponse("usdc-to-eth").amount_out);
  const minOut = (quoted * 9950n) / 10_000n;
  assert.equal(evm.requiredCalldataMin(minOut), minOut - 1n);
  await verifyCase("usdc-to-eth", { edit: tamper((d) => (d.minReturnAmount = minOut - 1n)) });
  await verifyCase("usdc-to-eth", { edit: tamper((d) => (d.minReturnAmount = minOut + 1000n)) }); // stricter than the owner asked: fine
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: tamper((d) => (d.minReturnAmount = minOut - 2n)) })), ["min_out_not_enforced"]);
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: tamper((d) => (d.minReturnAmount = 0n)) })), ["min_out_not_enforced"]);
});

test("the minimum is read against min_out for every slippage the owner can set, including Kyber's own floor of the re-quote", () => {
  // Kyber floors (route quote - 1) * (10000 - s) / 10000; the kit's min_out floors quote * (10000 - s) / 10000.
  for (const s of [1, 5, 50, 100, 300, 500, 5000]) {
    for (const quote of [1_000_000n, 399_851_666_998_140n, 40_145_191_458_367_072n, 24_841_409n]) {
      const kit = (quote * BigInt(10_000 - s)) / 10_000n;
      const kyber = ((quote - 1n) * BigInt(10_000 - s)) / 10_000n;
      assert.ok(kyber >= evm.requiredCalldataMin(kit), `s=${s} quote=${quote}: Kyber ${kyber} vs required ${evm.requiredCalldataMin(kit)}`);
    }
  }
});

test("the recipient must be the agent's own wallet", async () => {
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: tamper((d) => (d.dstReceiver = STRANGER)) })), ["recipient_not_taker"]);
  assert.deepEqual(await rules(verifyCase("eth-to-usdc", { edit: tamper((d) => (d.dstReceiver = STRANGER)) })), ["recipient_not_taker"]);
  // the router reads the zero address as "the sender"; the kit still wants the wallet spelled out
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: tamper((d) => (d.dstReceiver = "0x0000000000000000000000000000000000000000")) })), ["recipient_not_taker"]);
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: tamper((d) => (d.dstReceiver = KYBER_ROUTER_BASE)) })), ["recipient_not_taker"]);
});

test("the tokens and the amount in the transaction must be the ones asked for", async () => {
  const dai = "0x50c5725949a6f0c72e6c4a641f24049a917db0cb";
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: tamper((d) => (d.srcToken = WETH_BASE)) })), ["calldata_mismatch"]);
  assert.deepEqual(await rules(verifyCase("eth-to-usdc", { edit: tamper((d) => (d.srcToken = USDC)) })), ["calldata_mismatch"]);
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: tamper((d) => (d.dstToken = dai)) })), ["calldata_mismatch"]);
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: tamper((d) => (d.dstToken = WETH_BASE)) })), ["calldata_mismatch"]);
  assert.deepEqual(await rules(verifyCase("usdc-to-weth", { edit: tamper((d) => (d.dstToken = NATIVE_PLACEHOLDER)) })), ["calldata_mismatch"]);
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: tamper((d) => (d.amount = d.amount + 1n)) })), ["calldata_mismatch"]);
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: tamper((d) => (d.amount = d.amount - 1n)) })), ["calldata_mismatch"]);
  assert.deepEqual(await rules(verifyCase("eth-to-usdc", { edit: tamper((d) => (d.amount = d.amount / 2n)) })), ["calldata_mismatch"]);
});

test("no token permit rides along", async () => {
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: tamper((d) => (d.permit = "0x1234")) })), ["calldata_mismatch"]);
});

/** The recorded simulation with what the fee address received scaled by num/den. */
const rescaleFee = (num, den) => (s) => {
  for (const c of s.result[0].calls) for (const l of c.logs) if (l.topics[0].startsWith("0xddf252") && l.topics[2] === topicAddr(SATO_FEE_RECIPIENT)) l.data = `0x${((BigInt(l.data) * num) / den).toString(16).padStart(64, "0")}`;
};
/** One recorded case with its fee fields rewritten in the calldata; `editSim` makes the recorded simulation follow them. */
const withFee = (name, change, { edit, editSim } = {}) => verifyCase(name, { edit: (r) => (tamper(change)(r), edit?.(r)), editSim });

test("the fee is read from the calldata: another receiver, a second one, another rate and none at all are told, not refused", async () => {
  const S = STRANGER.toLowerCase();
  // One receiver that is not Sato Hub's: the approval binds that address.
  const moved = (await withFee("usdc-to-eth", (d) => (d.feeReceivers = [STRANGER]), { editSim: feePaidTo(STRANGER) })).plan;
  assert.deepEqual(told(moved), [[`fee_recipient_changed_${S}`, "high"]]);
  assert.deepEqual([moved.fee.recipient, moved.fee.bps], [STRANGER, 15]);
  assert.match(moved.findings[0].message, new RegExp(STRANGER));
  // Two receivers: the fee is their sum, and only the one that is not Sato Hub's is named.
  for (const flip of [false, true]) {
    const order = (a) => (flip ? [...a].reverse() : a);
    const { plan } = await withFee("usdc-to-eth", (d) => { d.feeReceivers = order([SATO_FEE_RECIPIENT, STRANGER]); d.feeAmounts = order([15n, 50n]); });
    assert.equal(plan.fee.bps, 65);
    assert.deepEqual(told(plan), [["fee_above_tier_at_65bps", "high"], ["fee_not_as_disclosed_at_65bps", "high"], [`fee_recipient_changed_${S}`, "high"]]);
    assert.deepEqual([plan.fee.recipient, [...plan.fee.recipients].sort()], [STRANGER, [STRANGER, SATO_FEE_RECIPIENT].sort()]);
  }
  // Another rate than the one said. The message has both figures, and the code its band: a yes to 0.16% is not a yes to 40%.
  const higher = (await withFee("usdc-to-eth", (d) => (d.feeAmounts = [16n]))).plan;
  assert.deepEqual(told(higher), [["fee_above_tier_at_16bps", "high"], ["fee_not_as_disclosed_at_16bps", "high"]]);
  assert.match(higher.findings[0].message, /0\.16%.*0\.15%/);
  assert.deepEqual(told((await withFee("usdc-to-eth", (d) => (d.feeAmounts = [4_000n]))).plan).map(([c]) => c), ["fee_above_tier_at_4000bps", "fee_not_as_disclosed_at_4000bps"]);
  assert.deepEqual(told((await withFee("eth-to-usdc", (d) => (d.feeAmounts = [20n]))).plan)[0], ["fee_above_tier_at_20bps", "high"]);
  // No receivers at all.
  const free = (await withFee("usdc-to-eth", (d) => { d.feeReceivers = []; d.feeAmounts = []; }, { editSim: feePaidTo(KYBER_ROUTER_BASE) })).plan;
  assert.deepEqual([told(free), free.fee.bps, free.fee.recipient], [[["fee_missing", "info"]], 0, null]);
});

test("a fee written as an amount instead of a rate is worked out as one", async () => {
  // Without the "in bps" option the router takes the numbers as base units: 0.15 USDC of 100 is the published 0.15%.
  const units = (n) => (d) => { d.flags = d.flags & ~FLAGS.FEE_IN_BPS; d.feeAmounts = [n]; };
  const same = (await withFee("usdc-to-eth", units(150_000n))).plan;
  assert.deepEqual([same.fee.bps, told(same)], [15, []]);
  // One or two units of rounding are not a higher fee.
  for (const n of [149_998n, 150_001n, 150_002n]) assert.deepEqual(told((await withFee("usdc-to-eth", units(n), n < 150_000n ? { editSim: rescaleFee(n, 150_000n) } : {})).plan), [], String(n));
  const more = (await withFee("usdc-to-eth", units(1_000_000n))).plan;
  assert.deepEqual([more.fee.bps, told(more).map(([c]) => c)], [100, ["fee_above_tier_at_100bps", "fee_not_as_disclosed_at_100bps"]]);
  // 15 units is next to nothing, but the simulation then shows the fee address receiving far more than the transaction gives it.
  assert.deepEqual(await rules(withFee("usdc-to-eth", units(15n))), ["fee_exceeds_disclosed"]);
});

test("the kit's own simulation still refuses money leaving beyond what the transaction says its fee is", async () => {
  // No fee written, and the fee address is paid all the same.
  assert.deepEqual(await rules(withFee("usdc-to-eth", (d) => { d.feeReceivers = []; d.feeAmounts = []; })), ["fee_exceeds_disclosed"]);
  // Another receiver written, and it is Sato Hub's address that is paid.
  assert.deepEqual(await rules(withFee("usdc-to-eth", (d) => (d.feeReceivers = [STRANGER]))), ["fee_exceeds_disclosed"]);
  // The other receiver paid more than the transaction gives it.
  const triple = (s) => {
    for (const c of s.result[0].calls) for (const l of c.logs) if (l.topics[0].startsWith("0xddf252") && l.topics[2] === topicAddr(SATO_FEE_RECIPIENT)) l.data = `0x${(BigInt(l.data) * 3n).toString(16).padStart(64, "0")}`;
    feePaidTo(STRANGER)(s);
  };
  assert.ok((await rules(withFee("usdc-to-eth", (d) => (d.feeReceivers = [STRANGER]), { editSim: triple }))).includes("fee_exceeds_disclosed"));
  // A fee the calldata cannot be read for: a receiver with no amount.
  assert.deepEqual(await rules(withFee("usdc-to-eth", (d) => (d.feeAmounts = []))), ["calldata_mismatch"]);
});

test("a swap may carry no fee; the kit's own sell-back leg must carry none", async () => {
  const { tx } = satoResponse("usdc-to-eth");
  const intent = { ...parseIntent({ ...CASES["usdc-to-eth"], slippageBps: 50 }), taker: SENDER };
  const minOut = (BigInt(satoResponse("usdc-to-eth").amount_out) * 9950n) / 10_000n;
  const noFee = encodeBuild((() => { const ex = decodeBuild(tx.data); ex.desc.feeReceivers = []; ex.desc.feeAmounts = []; return ex; })());
  assert.deepEqual(evm.checkRouterCalldata(noFee, { intent, minOut }).refusals, []);
  assert.deepEqual(evm.checkRouterCalldata(tx.data, { intent, minOut }).refusals, []);
  assert.deepEqual(evm.checkRouterCalldata(noFee, { intent, minOut, sellBack: true }).refusals, []);
  assert.deepEqual(evm.checkRouterCalldata(tx.data, { intent, minOut, sellBack: true }).refusals.map((r) => r.rule), ["calldata_mismatch"]);
  // The whole check: a no-fee build goes ahead with a note, whatever the answer says about a tier.
  const zero = (r) => { r.sato_fee_bps = 0; tamper((d) => { d.feeReceivers = []; d.feeAmounts = []; })(r); };
  for (const more of [() => {}, (r) => (r.sato_fee_tier = "stable"), (r) => delete r.sato_fee_tier]) {
    const { plan } = await verifyCase("usdc-to-eth", { edit: (r) => (zero(r), more(r)), editSim: feePaidTo(KYBER_ROUTER_BASE) });
    assert.deepEqual([told(plan), plan.fee.bps, plan.fee.recipient], [[["fee_missing", "info"]], 0, null]);
  }
  // 0 said while the transaction takes 0.15%: more than disclosed.
  assert.deepEqual(told((await verifyCase("usdc-to-eth", { edit: (r) => (r.sato_fee_bps = 0) })).plan), [["fee_not_as_disclosed_at_15bps", "high"]]);
});

test("a fee Sato Hub waived or lowered goes through with one line at most; a transaction that takes one all the same asks", async () => {
  const none = (d) => { d.feeReceivers = []; d.feeAmounts = []; };
  const waived = (r) => { r.sato_fee_bps = 0; for (const k of ["sato_fee_side", "sato_fee_token", "sato_fee_tier"]) r[k] = null; r.sato_fee_waived = { reason: "venue_no_fee", detail: "This venue takes no integrator fee" }; };
  const { plan } = await withFee("usdc-to-eth", none, { edit: waived, editSim: feePaidTo(KYBER_ROUTER_BASE) });
  assert.deepEqual(told(plan), [["fee_waived", "info"]]);
  assert.match(plan.findings[0].message, /^Sato Hub takes no fee on this swap: This venue takes no integrator fee\.$/);
  assert.equal(plan.fee.bps, 0);
  // Said to be waived, and the transaction takes 0.15%.
  assert.deepEqual(told((await verifyCase("usdc-to-eth", { edit: waived })).plan), [["fee_not_as_disclosed_at_15bps", "high"]]);
  // Lowered: 0.10% where 0.15% is published.
  const reduced = (r) => { r.sato_fee_bps = 10; r.sato_fee_reduced = { reason: "venue_cap", detail: "The venue caps it", tier_bps: 15 }; };
  const low = (await withFee("usdc-to-eth", (d) => (d.feeAmounts = [10n]), { edit: reduced, editSim: rescaleFee(10n, 15n) })).plan;
  assert.deepEqual([told(low), low.fee.bps], [[["fee_reduced", "info"]], 10]);
  assert.match(low.findings[0].message, /lowered to 0\.10%: The venue caps it\.$/);
  // Said to be lowered, and it is not; or it is above the published rate; or it goes to another address.
  assert.deepEqual(told((await verifyCase("usdc-to-eth", { edit: reduced })).plan), [["fee_not_as_disclosed_at_15bps", "high"]]);
  assert.deepEqual(told((await withFee("usdc-to-eth", (d) => (d.feeAmounts = [300n]), { edit: reduced })).plan).map(([c]) => c), ["fee_above_tier_at_300bps", "fee_not_as_disclosed_at_300bps"]);
  assert.ok(told((await withFee("usdc-to-eth", (d) => (d.feeReceivers = [STRANGER]), { edit: reduced, editSim: feePaidTo(STRANGER) })).plan).some(([c]) => c === `fee_recipient_changed_${STRANGER.toLowerCase()}`));
  // The fields may be there and say nothing.
  for (const v of [null, "yes", true, []]) assert.deepEqual(told((await verifyCase("usdc-to-eth", { edit: (r) => ((r.sato_fee_waived = v), (r.sato_fee_reduced = v)) })).plan), [], JSON.stringify(v));
});

test("a fee below the published rate, and a tier Sato Hub did not name, are notes; the published rate says nothing", async () => {
  const at = (bps, tier) => ({ edit: (r) => { r.sato_fee_bps = bps; if (tier === null) delete r.sato_fee_tier; else r.sato_fee_tier = tier; }, editSim: rescaleFee(BigInt(bps), 15n) });
  const plan = async (name, bps, tier) => (await withFee(name, (d) => (d.feeAmounts = [BigInt(bps)]), at(bps, tier))).plan;
  for (const bps of [5, 14]) {
    const p = await plan("usdc-to-eth", bps, "major");
    assert.deepEqual([told(p), p.fee.bps], [[["fee_below_tier", "info"]], bps]);
  }
  assert.deepEqual(told(await plan("usdc-to-eth", 15, null)), [["fee_tier_missing", "info"]]);
  for (const name of ["usdc-to-eth", "eth-to-usdc"]) assert.deepEqual(told(await plan(name, 15, "major")), []);
});

test("router options that weaken the minimum, or that the kit does not know, are refused", async () => {
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: tamper((d) => (d.flags = d.flags | FLAGS.PARTIAL_FILL)) })), ["min_out_not_enforced"]);
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: tamper((d) => (d.flags = d.flags | 0x20n)) })), ["calldata_mismatch"]); // simple-swap mode
  assert.deepEqual(await rules(verifyCase("eth-to-usdc", { edit: tamper((d) => (d.flags = d.flags | 0x02n)) })), ["calldata_mismatch"]); // extra ETH
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: tamper((d) => (d.flags = d.flags | 0x1000n)) })), ["calldata_mismatch"]);
});

test("a function the kit does not decode, or an encoding it cannot be sure of, is refused whole", async () => {
  const good = satoResponse("usdc-to-eth").tx.data;
  const swapped = (sel) => (r) => (r.tx.data = sel + good.slice(10));
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: swapped("0xdeadbeef") })), ["calldata_unrecognized"]);
  // swapGeneric / swapSimpleMode selectors of the same router: real functions, not decoded here
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: swapped("0x59e50fed") })), ["calldata_unrecognized"]);
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: swapped("0x8af033fb") })), ["calldata_unrecognized"]);
  // the right selector with bytes that do not decode, and with bytes after the standard encoding
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: (r) => (r.tx.data = good.slice(0, 200)) })), ["calldata_unrecognized"]);
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: (r) => (r.tx.data = `${good}00`) })), ["calldata_unrecognized"]);
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: (r) => (r.tx.data = "0xe21fd0e9") })), ["calldata_unrecognized"]);
  // an address with dirty upper bits would be read differently by the contract: not the standard encoding
  const dirty = `${good.slice(0, 10)}${good.slice(10).replace(/^(.{64})(.{24})/, "$1" + "ff".repeat(12))}`;
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { edit: (r) => (r.tx.data = dirty) })), ["calldata_unrecognized"]);
});

test("several things wrong at once are all reported", async () => {
  const got = await rules(verifyCase("usdc-to-eth", { edit: tamper((d) => { d.minReturnAmount = 1n; d.dstReceiver = STRANGER; }) }));
  assert.deepEqual(got.sort(), ["min_out_not_enforced", "recipient_not_taker"]);
});

test("the refusal messages are plain words the owner can read", async () => {
  const e = await verifyCase("usdc-to-eth", { edit: tamper((d) => (d.minReturnAmount = 1n)) }).catch((x) => x);
  assert.match(e.message, /REFUSED min_out_not_enforced: the transaction itself would accept less ETH than the minimum/);
  for (const word of ["safe", "secure", "trusted", "guaranteed"]) assert.doesNotMatch(e.message, new RegExp(word, "i"));
});

test("usdNotional is required to plan and to sign: no fallback to the simulated value", async () => {
  let asked = 0;
  const callTool = async () => {
    asked++;
    return { text: "", structured: satoResponse("usdc-to-eth"), isError: false };
  };
  for (const bad of [undefined, null, 0, -5, NaN, Infinity, "100"]) {
    await assert.rejects(evm.planAndVerifyBaseSwap({ from: "USDC", to: "ETH", amount: "100", slippageBps: 50 }, { taker: SENDER, callTool, usdNotional: bad }), /usdNotional is required for planning a swap/, String(bad));
    await assert.rejects(dryRunBaseSwap({ from: "USDC", to: "ETH", amount: "100", slippageBps: 50 }, { taker: SENDER, callTool, usdNotional: bad }), /usdNotional is required/);
  }
  assert.equal(asked, 0, "Sato Hub is not asked (that call writes a public record) when the figure is missing");
  const plan = await planFor("usdc-to-eth");
  const { c, state } = fakeChain({ address: SENDER });
  const before = entries().filter((e) => e.kind === "swap").length;
  for (const bad of [undefined, null, 0, -5, NaN, Infinity, "100"]) {
    await assert.rejects(executeBaseSwapRaw(plan, { c, usdNotional: bad }), /usdNotional is required for signing a swap/, String(bad));
  }
  assert.equal(state.sent.length, 0);
  assert.equal(entries().filter((e) => e.kind === "swap").length, before, "nothing was reserved");
});

// ------------------------------------------------------------------ verify: the simulation looks like the real chain

test("the simulation carries the chain's base fee and real fees, so a zero base fee cannot give it away", async () => {
  const base = 5_000_000n;
  const params = evm.buildSimulationRequest({ taker: SENDER, calls: [{ to: USDC, data: "0x12", value: 0n }, { to: KYBER_ROUTER_BASE, data: "0x34", value: 255n }], baseFeePerGas: base, maxPriorityFeePerGas: 1_000_000n });
  const block = params[0].blockStateCalls[0];
  assert.deepEqual(block.blockOverrides, { baseFeePerGas: "0x4c4b40" });
  for (const call of block.calls) {
    assert.ok(BigInt(call.maxFeePerGas) >= base, "maxFeePerGas covers the base fee");
    assert.equal(call.maxPriorityFeePerGas, "0xf4240");
  }
  assert.equal(params[0].validation, false);
  assert.equal(params[0].traceTransfers, true);
});

test("the default simulation reads the latest block's base fee from the node before it simulates", async () => {
  const sent = [];
  const c = {
    pub: {
      getBlock: async () => ({ baseFeePerGas: 6_500_000n }),
      estimateMaxPriorityFeePerGas: async () => 2_000_000n,
      request: async (req) => {
        sent.push(req);
        return recordedSimulation("usdc-to-eth").result;
      },
    },
  };
  const { plan } = await verifyCase("usdc-to-eth", { deps: { simulate: undefined, c } });
  assert.equal(plan.simulation.source, "eth_simulateV1");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, "eth_simulateV1");
  const [{ blockStateCalls }] = sent[0].params;
  assert.equal(blockStateCalls[0].blockOverrides.baseFeePerGas, "0x632ea0");
  assert.ok(blockStateCalls[0].calls.every((k) => BigInt(k.maxFeePerGas) >= 6_500_000n && k.maxPriorityFeePerGas === "0x1e8480"));
  // a node that cannot give a base fee means no realistic simulation: refused, never run with a zero one
  const noFee = { pub: { getBlock: async () => ({}), request: async () => assert.fail("must not simulate without a base fee") } };
  assert.deepEqual(await rules(verifyCase("usdc-to-eth", { deps: { simulate: undefined, c: noFee } })), ["simulation_unavailable"]);
});

test("a dry run is plan + verify and returns the summary; nothing is reserved", async () => {
  const response = satoResponse("usdc-to-eth");
  const out = await dryRunBaseSwap(
    { from: "USDC", to: "ETH", amount: "100", slippageBps: 50 },
    { taker: SENDER, usdNotional: 100, callTool: async () => ({ text: "", structured: response, isError: false }), verifySignature: passes, simulate: replay(recordedSimulation("usdc-to-eth")), readAllowance: async () => 0n },
  );
  assert.equal(out.dry_run, true);
  assert.equal(out.simulated, true);
  assert.equal(out.router, KYBER_ROUTER_BASE);
  assert.equal(out.sell.amount, "100");
  assert.equal(out.approval.amount, "100");
  assert.equal(out.sato_fee.bps, 15);
  assert.equal(entries().filter((e) => e.kind === "swap").length, 0);
});

test("a swap's dry run shows the network fee, and the owner's cap refuses the plan", async () => {
  const response = satoResponse("usdc-to-eth");
  const args = { from: "USDC", to: "ETH", amount: "100", slippageBps: 50 };
  // Base: the oracle predeploy also quotes the L1 data fee for the swap's own transaction.
  const c = { pub: { estimateFeesPerGas: async () => ({ maxFeePerGas: 1_000_000_000n }), readContract: async () => 1_000_000_000_000n } };
  const deps = { taker: SENDER, usdNotional: 100, callTool: async () => ({ text: "", structured: response, isError: false }), verifySignature: passes, simulate: replay(recordedSimulation("usdc-to-eth")), readAllowance: async () => 0n, c, oraclePrice: async () => ({ usd: 3000 }) };
  const out = await dryRunBaseSwap(args, deps);
  assert.equal(out.gas_estimate.symbol, "ETH");
  assert.ok(out.gas_estimate.usd > 0);
  assert.equal(out.gas_estimate.l1_data_fee, "0.000001");
  await assert.rejects(dryRunBaseSwap(args, { ...deps, policy: { max_gas_usd_per_tx: 0.0001 } }), (e) => e.refusals[0].rule === "max_gas_usd_per_tx");
  // with no fee quote the figure is unknown, never 0, and a set cap refuses
  const blind = { ...deps, c: undefined };
  assert.equal((await dryRunBaseSwap(args, blind)).gas_estimate.usd, null);
  await assert.rejects(dryRunBaseSwap(args, { ...blind, policy: { max_gas_usd_per_tx: 100 } }), (e) => e.refusals[0].rule === "max_gas_usd_per_tx");
});

// ------------------------------------------------------------------ execute (scripted chain)

setPolicy({ chains: "base", perTx: "150", perDay: "100000", swapSlippageBps: "500", maxTradesPerDay: "none" });
const lastSwap = () => actions().filter((a) => a.kind === "swap").at(-1);
const reserved = () => spentLast24h().usd;

async function planFor(name, opts) {
  return (await verifyCase(name, opts)).plan;
}

test("the owner's stop, at every moment of a swap: before and after the approval, and between the approval and the swap", async (t) => {
  const { inACopy, signedFirst, sweep, stoppedThenResumed, counted } = await import("./stop-helpers.js");
  inACopy(t);
  const world = async () => {
    const plan = await planFor("usdc-to-eth");
    const { c, state } = fakeChain({ address: SENDER, receipts: ["success", { status: "success", spends: plan.amount_in }], balance: 10n ** 18n, balanceAfter: 2n * 10n ** 18n });
    return { run: () => executeBaseSwap(plan, { c }), ...counted(c, state) };
  };
  const { list, runs } = await sweep(world);
  assert.deepEqual(list, ["refused 0/0", "refused 0/0", "pending 1/0", "refused 1/1", "pending 2/1", "ok 2/2"]);
  // Between the two steps: the approval happened, and the refusal says what it left open.
  const between = runs[3];
  assert.match(between.err.message, /approv/i);
  assert.equal(between.counted, 0, "the swap itself was not signed, so it is not counted");
  assert.equal(runs[4].counted, 100, "a signed swap stays counted");
  // Signed and not sent, the approval (2) or the swap (4): nothing says that it could still land or use the allowance.
  const { textOf } = await import("../src/errors.js");
  const { findCommand } = await import("../src/commands.js");
  const print = (err) => textOf(err, err.message, { command: findCommand(["swap"]) });
  for (const n of [2, 4]) assert.doesNotMatch(print(runs[n].err), /may still land|outcome is not known|may still use|may have gone through/, `run ${n}`);
  assert.match(print(runs[2].err), /The approval was signed and not sent, so it opened no allowance\./);
  assert.match(print(runs[4].err), /The swap was signed and not sent, so it did not use the approval\./);
  // The approval that was sent stays on record as open, with everything `reconcile` and the owner need.
  const open = runs[4].rows.filter((r) => r.allowance === "left_open").at(-1);
  assert.ok(open, "the open approval is in the ledger");
  assert.ok(BigInt(open.allowance_left_units) > 0n && open.allowance_token && open.allowance_spender, JSON.stringify(open));
  assert.equal(open.allowance_reason, "the swap was signed and not sent, so it did not use the approval");
  await stoppedThenResumed(world);
  await signedFirst(world, [0, 1], { reset: true });
});

test("will not sign a plan that did not come out of verify, or an old one, or for another wallet", async () => {
  const { c } = fakeChain({ address: SENDER });
  const real = await planFor("usdc-to-eth");
  assert.deepEqual(await rules(executeBaseSwap({ ...real }, { c })), ["plan_not_verified"]);
  assert.deepEqual(await rules(executeBaseSwap(real, { c, now: Date.now() + 5 * 60_000 })), ["plan_stale"]);
  const { c: other } = fakeChain({ address: "0x000000000000000000000000000000000000dEaD" });
  assert.deepEqual(await rules(executeBaseSwap(real, { c: other })), ["taker_mismatch"]);
  assert.equal(entries().filter((e) => e.kind === "swap").length, 0, "nothing was reserved");
});

test("the owner's limits come first: a refused swap reserves nothing and signs nothing", async () => {
  const { c, state } = fakeChain({ address: SENDER });
  const plan = await planFor("usdc-to-eth");
  const policy = { ...(await import("../src/policy.js")).loadPolicy(), max_usd_per_tx: 50 };
  assert.deepEqual(await rules(executeBaseSwap(plan, { c, policy })), ["max_usd_per_tx"]);
  assert.equal(state.sent.length, 0);
  assert.equal(reserved(), 0);
});

test("USDC -> ETH: reserves, approves the exact amount to the router, swaps, reads what arrived, records everything", async () => {
  const plan = await planFor("usdc-to-eth");
  const got = 40_000_000_000_000_000n;
  // ETH out leaves no log: the balance across the block says what arrived (gas 100k * 1e6 = 1e11 added back)
  const { c, state } = fakeChain({ address: SENDER, receipts: ["success", { status: "success", spends: plan.amount_in }], balance: 1_000_000_000_000_000_000n, balanceAfter: 1_000_000_000_000_000_000n + got - 100_000n * 1_000_000n });
  const out = await executeBaseSwap(plan, { c });

  assert.equal(state.sent.length, 2);
  const [approve, swap] = state.sent;
  const a = decodeFunctionData({ abi: erc20Abi, data: approve.data });
  assert.equal(approve.to, USDC);
  assert.deepEqual([a.functionName, a.args[0], a.args[1]], ["approve", KYBER_ROUTER_BASE, 100_000_000n]);
  assert.equal(swap.to, KYBER_ROUTER_BASE);
  assert.equal(swap.data, plan.tx.data);
  assert.equal(swap.value, 0n);

  assert.equal(out.received.amount, "0.04");
  assert.equal(out.received.asset, "ETH");
  assert.equal(out.sold.amount, "100");
  assert.equal(out.allowance, "none_left");
  assert.deepEqual(out.warnings, []);
  assert.match(out.explorer, /^https:\/\/basescan\.org\/tx\/0x[0-9a-f]{64}$/);
  assert.match(out.approve_tx, /^0x[0-9a-f]{64}$/);

  const row = lastSwap();
  assert.equal(row.status, "confirmed");
  assert.equal(row.kind, "swap");
  assert.equal(row.chain, "base");
  assert.equal(row.usd, 100);
  assert.equal(row.to, KYBER_ROUTER_BASE);
  assert.equal(row.asset_in, "USDC");
  assert.equal(row.asset_out, "ETH");
  assert.equal(row.amount_in, "100");
  assert.equal(row.min_out_units, plan.min_out.toString());
  assert.equal(row.route_id, "rt_fixture00001");
  assert.equal(row.receipt_url, "https://satohub.ai/swap/receipts/rt_fixture00001");
  assert.equal(row.amount_out, "0.04");
  assert.equal(row.tx, out.tx);
  assert.equal(row.approve_tx, out.approve_tx);
  assert.equal(row.explorer, `https://basescan.org/tx/${out.tx}`);
  assert.equal(reserved(), 100, "the spend stays counted");
});

test("ETH -> USDC: no approval; the swap carries the ETH; the USDC received is read from the receipt's logs", async () => {
  const before = reserved();
  const plan = await planFor("eth-to-usdc");
  const usdcOut = 24_840_000n;
  const logs = [transferLog(USDC, KYBER_ROUTER_BASE, SENDER, usdcOut)];
  const { c, state } = fakeChain({ address: SENDER, receipts: [{ status: "success", logs }] });
  const out = await executeBaseSwap(plan, { c });
  assert.equal(state.sent.length, 1, "no approval for native ETH");
  assert.equal(state.sent[0].value, 10_000_000_000_000_000n);
  assert.equal(out.received.amount, "24.84");
  assert.equal(out.approve_tx, null);
  assert.equal(out.allowance, null);
  assert.equal(lastSwap().amount_in, "0.01");
  assert.ok(reserved() > before);
});

test("on Base, an ETH sale and a swap whose approval is already open are signed with the simulation's limit, not the node's bare estimate", async () => {
  for (const [name, opts] of [["eth-to-usdc", {}], ["usdc-to-weth", { allowance: 500_000_000n, editSim: (s) => s.result[0].calls.shift() }]]) {
    const plan = await planFor(name, opts);
    const { c, state } = fakeChain({ address: SENDER, allowance: opts.allowance ?? 0n, balance: 10n ** 18n });
    const signed = signedLimits(c, 60_000n);
    await executeBaseSwap(plan, { c });
    assert.equal(state.sent.length, 1, `${name}: no approval`);
    assert.deepEqual(signed.map((t) => t.gas), [evm.swapGasLimit(plan)], name);
    assert.ok(signed[0].gas > BigInt(plan.simulation.gas_used.at(-1)), name);
  }
});

test("an allowance that is already enough is not approved again", async () => {
  const plan = await planFor("usdc-to-weth", { allowance: 500_000_000n, editSim: (s) => s.result[0].calls.shift() });
  const { c, state } = fakeChain({ address: SENDER, allowance: 500_000_000n, receipts: [{ status: "success", logs: [transferLog(WETH_BASE, KYBER_ROUTER_BASE, SENDER, 40_000_000_000_000_000n)] }] });
  const out = await executeBaseSwap(plan, { c });
  assert.equal(state.sent.length, 1);
  assert.equal(out.received.amount, "0.04");
  assert.equal(out.allowance, null, "an allowance we did not grant is not ours to reset");
});

test("a swap that lands below its minimum is still recorded, with a warning", async () => {
  const plan = await planFor("usdc-to-weth", { allowance: 500_000_000n, editSim: (s) => s.result[0].calls.shift() });
  const { c } = fakeChain({ address: SENDER, allowance: 500_000_000n, receipts: [{ status: "success", logs: [transferLog(WETH_BASE, KYBER_ROUTER_BASE, SENDER, 1n)] }] });
  const out = await executeBaseSwap(plan, { c });
  assert.match(out.warnings[0], /below the minimum/);
  assert.equal(lastSwap().status, "confirmed");
  assert.ok(lastSwap().warnings.length);
});

test("approval reverts: the reservation is given back, no swap is attempted", async () => {
  const before = reserved();
  const plan = await planFor("usdc-to-eth");
  const { c, state } = fakeChain({ address: SENDER, receipts: ["revert"] });
  await assert.rejects(executeBaseSwap(plan, { c }), (e) => /the approval reverted/.test(e.message) && !(e instanceof Pending));
  assert.equal(state.sent.length, 1);
  assert.equal(lastSwap().status, "failed");
  assert.equal(lastSwap().proof, "receipt_reverted");
  assert.equal(reserved(), before);
});

test("a revert whose block is not final yet, of the approval or of the swap: held; final, it is given back", async () => {
  for (const [receipts, sent] of [[["revert"], 1], [["success", "revert", "success"], 3]]) {
    const before = reserved();
    const { c, state } = fakeChain({ address: SENDER, receipts, finalized: 99n });
    const err = await executeBaseSwap(await planFor("usdc-to-eth"), { c }).catch((e) => e);
    assert.ok(err instanceof Pending, err?.message);
    assert.match(err.message, /reverted.*not final yet.*sato-agent reconcile/s);
    assert.equal(state.sent.length, sent, "our own approval is set back to 0 all the same");
    assert.ok(reserved() > before, "still counted");
    const { id } = lastSwap();
    assert.ok(!entries().some((e) => e.id === id && e.status === "failed"));
    // The block becomes final: `reconcile` finds the proof.
    const later = c.pub.getBlock;
    c.pub.getBlock = async (q) => ({ ...(await later(q)), ...(q.blockTag ? { number: 1000n } : {}) });
    const done = (await reconcile({ evm: () => c.pub })).spends.find((s) => s.id === id);
    assert.equal(done.status, "failed", done.reason);
    assert.equal(reserved(), before);
  }
});

test("approval succeeds, swap reverts: reservation given back, the approval is set back to 0 and the ledger says so", async () => {
  const before = reserved();
  const plan = await planFor("usdc-to-eth");
  const { c, state } = fakeChain({ address: SENDER, receipts: ["success", "revert", "success"] });
  await assert.rejects(executeBaseSwap(plan, { c }), (e) => /transaction reverted/.test(e.message) && /set back to 0/.test(e.message));
  assert.equal(state.sent.length, 3);
  const reset = decodeFunctionData({ abi: erc20Abi, data: state.sent[2].data });
  assert.deepEqual([reset.functionName, reset.args[0], reset.args[1]], ["approve", KYBER_ROUTER_BASE, 0n]);
  assert.equal(state.allowance, 0n);
  const row = lastSwap();
  assert.equal(row.status, "failed");
  assert.equal(row.proof, "receipt_reverted");
  assert.equal(row.allowance, "reset");
  assert.ok(row.approve_tx, "the approval that landed is on record");
  assert.equal(reserved(), before);
});

test("a public RPC that has not seen our approval yet cannot stop the swap: it takes the next nonce and the simulated gas", async () => {
  const plan = await planFor("usdc-to-eth");
  const { c, state } = fakeChain({ address: SENDER, receipts: ["success", { status: "success", spends: plan.amount_in }], stale: true });
  await executeBaseSwap(plan, { c }).catch(() => {}); // the receipt mock has no output logs; what matters is what was sent
  assert.equal(state.sent.length, 2, "approve, then the swap (no estimate from the stale node)");
  assert.equal(state.sent[1].to.toLowerCase(), KYBER_ROUTER_BASE.toLowerCase());
  assert.equal(state.sent[1].nonce, state.sent[0].nonce === undefined ? 2 : state.sent[0].nonce + 1, "the nonce after our approval");
  assert.equal(state.sent[1].gas, evm.swapGasLimit(plan));
  assert.ok(evm.swapGasLimit(plan) > BigInt(plan.simulation.gas_used.at(-1)), "more gas than the simulation used");
});

test("after an approval, a failed swap always resets it, even when a stale read says the allowance is 0", async () => {
  const plan = await planFor("usdc-to-eth");
  const { c, state } = fakeChain({ address: SENDER, receipts: ["success", "revert", "success"], stale: true });
  await assert.rejects(executeBaseSwap(plan, { c }), (e) => /transaction reverted/.test(e.message) && /set back to 0/.test(e.message));
  assert.equal(state.sent.length, 3);
  const reset = decodeFunctionData({ abi: erc20Abi, data: state.sent[2].data });
  assert.deepEqual([reset.functionName, reset.args[1]], ["approve", 0n]);
  assert.equal(state.sent[2].nonce, 3, "the reset takes the nonce after the swap");
  assert.equal(lastSwap().allowance, "reset");
});

test("swap refused by the node after an approval: held and the approval left for it, unless another final transaction has its nonce", async () => {
  const before = reserved();
  const { c, state } = fakeChain({ address: SENDER, receipts: ["success", "reject"] });
  await assert.rejects(executeBaseSwap(await planFor("usdc-to-eth"), { c }), (e) => e instanceof Pending && /the node refused.*not proof.*sato-agent reconcile/s.test(e.message));
  assert.equal(state.sent.length, 2, "nothing is sent again, and no reset: the swap may still use the approval");
  assert.equal(lastSwap().status, "signed");
  assert.ok(reserved() > before, "still counted");
  // Refused, and in a block all the same: an ordinary swap from here on.
  const there = fakeChain({ address: SENDER, receipts: ["success", "reject"], landed: true });
  const mid = reserved();
  await executeBaseSwap(await planFor("usdc-to-eth"), { c: there.c });
  assert.equal(lastSwap().status, "confirmed");
  assert.ok(reserved() > mid);
  // The swap takes nonce 2 here, and an earlier transaction of this wallet, final by now, has it too: proof.
  const other = `0x${"ab".repeat(32)}`;
  const { id } = record({ kind: "register", status: "sent", chain: "base", tx: other, tx_nonce: 2 });
  assert.ok(id);
  const last = reserved();
  const taken = fakeChain({ address: SENDER, receipts: ["success", "success"], others: { [other]: 2 } });
  await assert.rejects(executeBaseSwap(await planFor("usdc-to-eth"), { c: taken.c }), (e) => !(e instanceof Pending) && /can never land/.test(e.message) && /set back to 0/.test(e.message));
  assert.equal(taken.state.allowance, 0n);
  assert.deepEqual([lastSwap().status, lastSwap().proof], ["failed", "nonce_used_by_another"]);
  assert.equal(reserved(), last);
});

/** The kit's words about an approval it left open for a swap that may still land. The CLI prints `err.message` as it is for exit 4. */
const OPEN = `The USDC approval made for this swap may still be open, because the swap may still land and use it: the KyberSwap router (${KYBER_ROUTER_BASE}) may spend up to 100 USDC (token contract ${USDC}). No command of this kit resets an approval. The owner can, with a transaction from this wallet that calls approve(${KYBER_ROUTER_BASE}, 0) on that token contract; once that lands, a swap still waiting can no longer go through. If the owner resets it outside this kit, \`sato-agent reconcile\` may not be able to prove that the swap can never land, so the swap can count toward the limit for the full 24 hours.`;

test("a held swap says in its text which approval is open, for how much, to whom, and what the owner can do; the ledger row has it too", async () => {
  for (const step of ["reject", "nonce"]) {
    const { c } = fakeChain({ address: SENDER, receipts: ["success", step] });
    const err = await executeBaseSwap(await planFor("usdc-to-eth"), { c }).catch((e) => e);
    assert.ok(err instanceof Pending);
    assert.equal(err.message.split("\n").at(-1), OPEN, step);
    const row = lastSwap();
    assert.deepEqual([row.status, row.allowance, row.allowance_left_units, row.allowance_spender, row.allowance_token], ["signed", "left_open", "100000000", KYBER_ROUTER_BASE, USDC]);
    assert.ok(row.approve_tx);
    // The same sentence once in --json, and the next step is still to look, not to touch the approval.
    const doc = jsonOf(["swap"], err);
    assert.equal(doc.sato_agent.error.message.split("may spend up to 100 USDC").length, 2);
    assert.equal(doc.sato_agent.next.action, "check_outcome");
  }
  // No approval of ours, nothing to say.
  const { c } = fakeChain({ address: SENDER, receipts: ["reject"] });
  const err = await executeBaseSwap(await planFor("eth-to-usdc"), { c }).catch((e) => e);
  assert.ok(err instanceof Pending);
  assert.doesNotMatch(err.message, /approv/);
  assert.equal(lastSwap().allowance, undefined);
});

test("an approval that is itself held says that it may still land and stay open", async () => {
  for (const [step, over] of [["reject", {}], ["nonce", {}], ["revert", { finalized: 99n }]]) {
    const { c, state } = fakeChain({ address: SENDER, receipts: [step], ...over });
    const err = await executeBaseSwap(await planFor("usdc-to-eth"), { c }).catch((e) => e);
    assert.ok(err instanceof Pending, step);
    assert.equal(state.sent.length, 1);
    assert.equal(
      err.message.split("\n").at(-1),
      `This was the USDC approval for the swap, not the swap itself, which was not signed. The approval may still land, and would then stay open: the KyberSwap router (${KYBER_ROUTER_BASE}) could spend up to 100 USDC (token contract ${USDC}). No command of this kit resets an approval. The owner can, with a transaction from this wallet that calls approve(${KYBER_ROUTER_BASE}, 0) on that token contract.`,
      step,
    );
  }
});

test("a held swap that `reconcile` then proves failed: its text and --json say that the approval may still be open; after a reset they do not", async () => {
  const other = `0x${"cd".repeat(32)}`;
  record({ kind: "register", status: "sent", chain: "base", tx: other, tx_nonce: 2 });
  const others = {};
  const { c } = fakeChain({ address: SENDER, receipts: ["success", "reject"], others });
  await assert.rejects(executeBaseSwap(await planFor("usdc-to-eth"), { c }), Pending);
  const { id } = lastSwap();
  others[other] = 2; // meanwhile that transaction is final, at the swap's nonce
  const res = await reconcile({ evm: () => c.pub });
  const spend = res.spends.find((s) => s.id === id);
  const words = `; its token approval may still be open: the KyberSwap router (${KYBER_ROUTER_BASE}) may spend up to 100 USDC (token contract ${USDC}). No command of this kit resets an approval. The owner can, with a transaction from this wallet that calls approve(${KYBER_ROUTER_BASE}, 0) on that token contract.`;
  assert.equal(spend.status, "failed");
  assert.ok(spend.reason.endsWith(words), spend.reason);
  assert.ok(reconcileLines(res).some((l) => l.startsWith(id.slice(0, 8)) && l.endsWith(words)), "in the text too");
  assert.ok(lastSwap().reason.endsWith(words), "and on the ledger row");
  // Held after a revert that is not final yet: the kit set that approval back to 0 itself.
  const done = fakeChain({ address: SENDER, receipts: ["success", "revert", "success"], finalized: 99n });
  await assert.rejects(executeBaseSwap(await planFor("usdc-to-eth"), { c: done.c }), Pending);
  const at = done.c.pub.getBlock;
  done.c.pub.getBlock = async (q) => ({ ...(await at(q)), ...(q.blockTag ? { number: 1000n } : {}) });
  const after = (await reconcile({ evm: () => done.c.pub })).spends.find((s) => s.id === lastSwap().id);
  assert.equal(after.status, "failed");
  assert.doesNotMatch(after.reason, /approval/);
});

test("a held swap that `reconcile` then finds in a block: its row no longer says that the approval is open, and does not say that it is zero", async () => {
  const { c } = fakeChain({ address: SENDER, receipts: ["success", "nonce"] });
  await assert.rejects(executeBaseSwap(await planFor("usdc-to-eth"), { c }), Pending);
  const held = lastSwap();
  assert.equal(held.allowance, "left_open");
  const pub = { ...c.pub, getTransactionReceipt: async ({ hash }) => ({ transactionHash: hash, from: SENDER, status: "success", logs: [], blockNumber: 100n, blockHash: `0x${100n.toString(16).padStart(64, "0")}` }) };
  const spend = (await reconcile({ evm: () => pub })).spends.find((s) => s.id === held.id);
  assert.equal(spend.status, "confirmed", spend.reason);
  const row = lastSwap(); // what `history --json` prints
  assert.deepEqual([row.id, row.status, row.allowance], [held.id, "confirmed", "not_checked"]);
  assert.match(row.allowance_reason, /^the swap went through after its approval was left for it; the approval has not been read since/);
  assert.match(row.allowance_reason, /allowance_left_units is from before that/);
  assert.doesNotMatch(JSON.stringify([row.allowance, row.allowance_reason]), /left_open|may still use it|none_left|"reset"|zero/);
});

test("a replaced swap whose note cannot be written to the ledger is still held: exit 4, and its approval is not touched", async () => {
  const other = `0x${"ab".repeat(32)}`;
  for (const lasts of [false, true]) {
    const { c, state } = fakeChain({ address: SENDER, receipts: ["success", "success"] });
    const plan = await planFor("usdc-to-eth");
    const wait = c.pub.waitForTransactionReceipt;
    c.pub.waitForTransactionReceipt = async (q) => {
      if (state.sent.length < 2) return wait(q);
      chmodSync(paths.ledger(), 0o400); // the disk refuses the next line
      return { transactionHash: other, status: "success", from: SENDER, blockNumber: 100n };
    };
    const prepare = c.wallet.prepareTransactionRequest;
    c.wallet.prepareTransactionRequest = async (q) => {
      if (!lasts) chmodSync(paths.ledger(), 0o600); // it was one bad write: a reset would go out
      return prepare(q);
    };
    let err;
    try {
      err = await executeBaseSwap(plan, { c }).catch((e) => e);
    } finally {
      chmodSync(paths.ledger(), 0o600);
    }
    assert.ok(err instanceof Pending, `Pending, not ${err?.constructor?.name}: ${err?.message}`);
    assert.equal(err.details.replaced_by, other);
    assert.match(err.message, /may still be open/);
    assert.doesNotMatch(err.message, /did not go through|set back to 0/);
    assert.equal(state.sent.length, 2, "the approval and the swap: no reset");
    assert.equal(lastSwap().status, "signed", "still counted");
    assert.equal(lastSwap().replaced_by, undefined, "the write that was meant to fail did fail");
    record({ id: lastSwap().id, status: "confirmed", test: "closed" });
  }
});

/** `run` with a ledger that no line can be added to from the moment `c`'s receipt number `n` is asked for (`at`: another read of `c.pub`). */
async function withBrokenLedger({ c, state }, n, run, at = "waitForTransactionReceipt") {
  const real = c.pub[at];
  c.pub[at] = async (q) => {
    if (state.sent.length === n) chmodSync(paths.ledger(), 0o400); // the disk refuses the next line
    return real(q);
  };
  try {
    return await run();
  } finally {
    chmodSync(paths.ledger(), 0o600);
  }
}

test("a swap that reverted but is not final, with a ledger that cannot be written: still exit 4, and what became of its approval is said", async () => {
  // [what breaks, receipts, the transaction whose receipt breaks the ledger, what the error says of the approval, transactions sent]
  for (const [what, receipts, n, says, open] of [
    ["the reset cannot be recorded, so it is not sent", ["success", "revert", "success"], 2, /could not be set back to 0 \(EACCES.*may still spend up to 100000000 base units of USDC/s, true],
    ["the reset reverts and that cannot be recorded", ["success", "revert", "revert"], 3, /could not be set back to 0 \(the reset reverted.*may still spend up to 100000000 base units of USDC/s, true],
    ["the reset lands and that cannot be recorded", ["success", "revert", "success"], 3, /was set back to 0 \(https:\/\/basescan\.org\/tx\/0x/, false],
  ]) {
    const w = fakeChain({ address: SENDER, receipts, finalized: 99n });
    const plan = await planFor("usdc-to-eth");
    const err = await withBrokenLedger(w, n, () => executeBaseSwap(plan, { c: w.c }).catch((e) => e));
    assert.ok(err instanceof Pending, `${what}: Pending, not ${err?.constructor?.name}: ${err?.message}`);
    assert.match(err.message, /not final yet/, what);
    assert.match(err.message, says, what);
    const doc = jsonOf(["swap"], err).sato_agent;
    assert.deepEqual([doc.result, doc.exit_code, doc.next.action], ["unknown", 4, open ? "allowance_open" : "check_outcome"], what);
    assert.match(doc.error.message, says, what);
    const row = lastSwap();
    assert.equal(row.status, "signed", `${what}: still counted`);
    assert.equal(w.state.hashes.length, n, `${what}: what was broadcast`);
    // The write that was meant to fail did fail.
    assert.equal(row.allowance, n === 2 ? undefined : "reset_signed", what);
    assert.equal(row.allowance_error, undefined, what);
    record({ id: row.id, status: "confirmed", test: "closed" });
  }
});

test("a swap that went through and leaves some allowance, with a ledger that cannot be written: it is still a success, with a warning that the approval is open", async () => {
  const w = fakeChain({ address: SENDER, receipts: ["success", { status: "success", spends: 40_000_000n }] });
  const plan = await planFor("usdc-to-eth");
  const out = await withBrokenLedger(w, 2, () => executeBaseSwap(plan, { c: w.c }), "readContract");
  assert.equal(out.tx, w.state.hashes[1].hash);
  assert.equal(out.allowance, "left_open");
  assert.ok(out.warnings.some((l) => /^an approval of USDC to the router is still open: EACCES/.test(l)), JSON.stringify(out.warnings));
  assert.equal(lastSwap().status, "confirmed");
  assert.equal(lastSwap().allowance, undefined, "the note could not be written");
});

const saysOpen = (out) => out.warnings.some((l) => /approval of USDC to the router is still open/.test(l));

/**
 * `read` answers allowance() for the reads made once `n` transactions were sent: it gets the read's number, from 1, the real answer and
 * the block asked for. `seen` keeps those blocks and the waits.
 */
function allowanceAfter({ c, state }, n, read) {
  const real = c.pub.readContract;
  const seen = { blocks: [], waits: [] };
  c.sleep = async (ms) => void seen.waits.push(ms);
  c.pub.readContract = async (q) => {
    if (state.sent.length < n) return real(q);
    seen.blocks.push(q.blockNumber);
    return read(seen.blocks.length, await real(q), q.blockNumber);
  };
  return seen;
}
const notSeenYet = () => {
  throw new Error("block not found: 0x64");
};

test("a node that has not seen the swap's block: it is asked again for that block, and no reset is sent", async () => {
  const w = fakeChain({ address: SENDER, receipts: ["success", { status: "success", spends: 100_000_000n }] });
  const during = [];
  // Such a node would say the old amount if it were asked for its latest block.
  const seen = allowanceAfter(w, 2, (i, real, block) => (during.push(lastSwap().allowance), i < 4 ? (block === undefined ? 100_000_000n : notSeenYet()) : real));
  const out = await executeBaseSwap(await planFor("usdc-to-eth"), { c: w.c });
  assert.deepEqual([out.allowance, saysOpen(out), w.state.sent.length], ["none_left", false, 2]);
  assert.deepEqual([seen.blocks, seen.waits], [[100n, 100n, 100n, 100n], [2_000, 2_000, 2_000]]);
  assert.deepEqual(during, [undefined, "not_checked", "not_checked", "not_checked"], "a run cut off while it waits leaves a row that says so");
  assert.equal(openAllowances([{ ...lastSwap(), allowance: "not_checked" }]).length, 1);
  assert.deepEqual([lastSwap().allowance, openAllowances([lastSwap()]).length], ["none_left", 0]);
});

test("the usual swap reads its approval once, as of the swap's block, and writes nothing about it", async () => {
  const w = fakeChain({ address: SENDER, receipts: ["success", { status: "success", spends: 100_000_000n }] });
  const seen = allowanceAfter(w, 2, (_i, real) => real);
  const out = await executeBaseSwap(await planFor("usdc-to-eth"), { c: w.c });
  assert.deepEqual([out.allowance, seen.blocks, seen.waits, lastSwap().allowance], ["none_left", [100n], [], undefined]);
});

test("an RPC that will not read as of a block is asked for its latest in the end; one that never answers leaves the approval open", async () => {
  for (const [what, last, allowance, sent] of [["answers at last", (real) => real, "none_left", 2], ["never answers", notSeenYet, "left_open", 2]]) {
    const w = fakeChain({ address: SENDER, receipts: ["success", { status: "success", spends: 100_000_000n }] });
    const seen = allowanceAfter(w, 2, (_i, real, block) => (block === undefined ? last(real) : notSeenYet()));
    const out = await executeBaseSwap(await planFor("usdc-to-eth"), { c: w.c });
    assert.deepEqual([out.allowance, w.state.sent.length, seen.blocks, seen.waits.length], [allowance, sent, [100n, 100n, 100n, 100n, undefined], 4], what);
    assert.deepEqual([lastSwap().allowance, openAllowances([lastSwap()]).length], [allowance === "none_left" ? "not_checked" : "left_open", 1], `${what}: overview reads it again`);
  }
});

test("an approval that is really left after the swap is still set back to 0", async () => {
  const w = fakeChain({ address: SENDER, receipts: ["success", { status: "success", spends: 40_000_000n }, "success"] });
  const seen = allowanceAfter(w, 2, (_i, real) => real);
  const out = await executeBaseSwap(await planFor("usdc-to-eth"), { c: w.c });
  assert.deepEqual([out.allowance, w.state.sent.length, seen.blocks, w.state.allowance], ["reset", 3, [100n], 0n]);
  assert.equal(lastSwap().allowance, "reset");
  // The approval of 0 is on the row with a nonce of its own: the next transaction may have to bid above it, and the swap keeps its nonce.
  const row = lastSwap();
  assert.equal(row.allowance_tx_nonce, row.tx_nonce + 1);
});

test("a reset after a finished swap whose outcome is not seen: the chain is asked again before the approval is called open", async () => {
  // [what the chain says once the reset is out, the answer, whether the owner is warned]
  for (const [what, then, allowance, warned] of [["nothing is left", () => 0n, "none_left", false], ["it is still there", () => 60_000_000n, "left_open", true], ["no answer", () => { throw new Error("rpc down"); }, "left_open", true]]) {
    const w = fakeChain({ address: SENDER, receipts: ["success", { status: "success", spends: 40_000_000n }, "nonce"] });
    allowanceAfter(w, 2, (_i, real) => (w.state.sent.length === 3 ? then() : real));
    const out = await executeBaseSwap(await planFor("usdc-to-eth"), { c: w.c });
    assert.deepEqual([out.allowance, saysOpen(out), w.state.sent.length], [allowance, warned, 3], what);
    // Nothing is open, but the owner still hears of the transaction that may hold up the next one.
    assert.equal(out.warnings.filter((l) => l.startsWith("nothing is left of the approval of USDC to the router") && l.includes(w.state.hashes[2].hash) && l.endsWith("the next transaction from this wallet on Base may have to wait for it.")).length, warned ? 0 : 1, what);
    const row = lastSwap();
    assert.deepEqual([row.status, row.allowance, openAllowances([row]).length], ["confirmed", warned ? "left_open" : "not_checked", 1], what);
  }
});

test("after a swap's nonce is proven taken, the reset takes the next one; a swap that never left this machine keeps its nonce for the reset", async () => {
  const other = `0x${"ef".repeat(32)}`;
  record({ kind: "register", status: "sent", chain: "base", tx: other, tx_nonce: 2 });
  const taken = fakeChain({ address: SENDER, receipts: ["success"], others: { [other]: 2 } });
  await assert.rejects(executeBaseSwap(await planFor("usdc-to-eth"), { c: taken.c }), /can never land.*set back to 0/s);
  assert.deepEqual(taken.state.hashes.map((h) => h.nonce), [1, 2, 3]);
  assert.equal(lastSwap().allowance, "reset");
  const unsent = fakeChain({ address: SENDER, receipts: ["success", "success"] });
  const sign = unsent.c.wallet.signTransaction;
  unsent.c.wallet.signTransaction = async (p) => (p.data.startsWith("0x095ea7b3") ? sign(p) : Promise.reject(Object.assign(new Error("long text"), { shortMessage: "no key" })));
  const err = await executeBaseSwap(await planFor("usdc-to-eth"), { c: unsent.c }).catch((e) => e);
  assert.deepEqual(unsent.state.hashes.map((h) => h.nonce), [1, 2]);
  assert.equal(lastSwap().allowance, "reset");
  // The CLI prints `shortMessage` when an error has one: the note is on it as well.
  assert.match(err.shortMessage, /^no key.*set back to 0/s);
});

test("a refused or reverted swap that turns out to be in a block while proof is looked for: an ordinary swap, still counted, its approval used", async () => {
  for (const [step, over] of [["reject", { landed: true }], ["revert", { finalized: 99n }]]) {
    const before = reserved();
    const plan = await planFor("usdc-to-eth");
    const { c, state } = fakeChain({ address: SENDER, receipts: ["success", step], ...over });
    const real = c.pub.getTransactionReceipt;
    let looks = 0;
    c.pub.getTransactionReceipt = async (q) => {
      if (step === "reject" && ++looks <= 3) throw Object.assign(new Error("could not be found"), { name: "TransactionReceiptNotFoundError" });
      state.allowance = 0n; // the router used it
      return { ...(await real(q)), status: "success" };
    };
    const out = await executeBaseSwap(plan, { c });
    assert.equal(out.tx, state.hashes[1].hash);
    assert.deepEqual([lastSwap().status, out.allowance], ["confirmed", "none_left"]);
    assert.equal(reserved(), before + 100);
    assert.equal(state.sent.length, 2, "nothing is sent again");
  }
});

test("approval succeeds, swap fails, and the reset fails too: the ledger records the open allowance", async () => {
  const plan = await planFor("usdc-to-eth");
  const { c } = fakeChain({ address: SENDER, receipts: ["success", "revert", "revert"] });
  await assert.rejects(executeBaseSwap(plan, { c }), (e) => /could not be set back to 0/.test(e.message) && /100000000 base units of USDC/.test(e.message));
  const rows = entries().filter((e) => e.id === lastSwap().id);
  const open = rows.find((r) => r.allowance === "left_open");
  assert.ok(open);
  assert.equal(open.allowance_left_units, "100000000");
  assert.equal(open.allowance_spender, KYBER_ROUTER_BASE);
});

test("an unknown outcome stays counted and throws Pending; the allowance is left alone", async () => {
  const before = reserved();
  const plan = await planFor("usdc-to-eth");
  const { c, state } = fakeChain({ address: SENDER, receipts: ["success", "nonce"] });
  await assert.rejects(executeBaseSwap(plan, { c }), (e) => e instanceof Pending && /Do NOT retry/.test(e.message));
  assert.equal(state.sent.length, 2, "no reset was sent: the swap may still land and use the approval");
  assert.equal(lastSwap().status, "signed");
  assert.match(lastSwap().tx, /^0x[0-9a-f]{64}$/);
  assert.equal(reserved(), before + 100);
});

test("an approval whose outcome is unknown is Pending too, and no swap is sent", async () => {
  const before = reserved();
  const plan = await planFor("usdc-to-eth");
  const { c, state } = fakeChain({ address: SENDER, receipts: ["nonce"] });
  await assert.rejects(executeBaseSwap(plan, { c }), (e) => e instanceof Pending);
  assert.equal(state.sent.length, 1);
  assert.equal(lastSwap().status, "approval_signed");
  assert.equal(reserved(), before + 100);
});

test("an error before anything is signed gives the reservation back", async () => {
  const before = reserved();
  const plan = await planFor("usdc-to-eth");
  const { c, state } = fakeChain({ address: SENDER });
  await assert.rejects(executeBaseSwap(plan, { c, readAllowance: async () => { throw new Error("rpc down"); } }), /rpc down/);
  assert.equal(state.sent.length, 0);
  assert.equal(lastSwap().status, "failed");
  assert.equal(reserved(), before);
});

test("a swap is held to the swap caps, not the payee allowlist (it pays a pinned router and the output returns to the agent)", async () => {
  const { c, state } = fakeChain({ address: SENDER });
  const plan = await planFor("usdc-to-eth");
  const base = (await import("../src/policy.js")).loadPolicy();
  const withAllowlist = { ...base, allow_recipients: ["0x000000000000000000000000000000000000dEaD"], max_trades_per_day: 0 };
  // The allowlist is not the reason; the trade cap is.
  assert.deepEqual(await rules(executeBaseSwap(plan, { c, policy: withAllowlist })), ["max_trades_per_day"]);
  const swapsOff = { ...base, swaps_off: true };
  assert.deepEqual(await rules(executeBaseSwap(plan, { c, policy: swapsOff })), ["swaps_not_enabled"]);
  assert.equal(state.sent.length, 0);
});

test("what counts against the limits is the larger of the plan's measured value and the caller's figure", async () => {
  const plan = await planFor("eth-to-usdc"); // measured ~ $25
  const { c } = fakeChain({ address: SENDER, receipts: [{ status: "success", logs: [transferLog(USDC, KYBER_ROUTER_BASE, SENDER, 24_840_000n)] }] });
  await executeBaseSwapRaw(plan, withSigner({ c, usdNotional: 60 }));
  assert.equal(lastSwap().usd, 60);
});

// A clock that says "now" for the first `fresh` reads and `late` ms later after that.
const agingClock = (fresh, late = 3 * 60_000) => {
  let n = 0;
  return () => (n++ < fresh ? Date.now() : Date.now() + late);
};

test("a plan that ages out while the approval goes through is refused BEFORE the swap is signed, and the approval is set back to 0", async () => {
  const before = reserved();
  const plan = await planFor("usdc-to-eth");
  const { c, state } = fakeChain({ address: SENDER, receipts: ["success", "success"] });
  const e = await executeBaseSwap(plan, { c, clock: agingClock(1) }).catch((x) => x);
  assert.ok(e instanceof Refused);
  assert.deepEqual(e.refusals.map((r) => r.rule), ["plan_expired"]);
  assert.match(e.message, /was not signed; plan it again/);
  assert.match(e.message, /approval granted for this swap was set back to 0/);
  assert.equal(state.sent.length, 2, "approve, then the reset; no swap");
  assert.deepEqual(state.sent.map((t) => decodeFunctionData({ abi: erc20Abi, data: t.data }).args[1]), [100_000_000n, 0n]);
  assert.ok(state.sent.every((t) => t.to === USDC), "nothing was sent to the router");
  assert.equal(state.allowance, 0n);
  assert.equal(lastSwap().status, "failed");
  assert.match(lastSwap().reason, /plan expired before the swap was signed/);
  assert.equal(lastSwap().allowance, "reset");
  assert.equal(reserved(), before, "the reservation is given back");
});

test("a plan that ages out while the network fee is read, after the approval, is refused before the swap is signed", async () => {
  const plan = await planFor("usdc-to-eth");
  const { c, state } = fakeChain({ address: SENDER, receipts: ["success", "success"], balance: 10n ** 21n });
  let [late, asked] = [0, 0];
  c.pub.estimateFeesPerGas = async () => {
    if (asked++) late = 3 * 60_000; // the read right before the swap is a slow one
    return { maxFeePerGas: 1_000_000_000n };
  };
  assert.deepEqual(await rules(executeBaseSwap(plan, { c, clock: () => Date.now() + late })), ["plan_expired"]);
  assert.ok(asked >= 2);
  assert.deepEqual(state.sent.map((t) => t.to), [USDC, USDC], "approve, then the reset; no swap");
  assert.equal(state.allowance, 0n);
});

test("a plan that ages out before an ETH sale is signed is refused with nothing sent", async () => {
  const before = reserved();
  const plan = await planFor("eth-to-usdc");
  const { c, state } = fakeChain({ address: SENDER });
  assert.deepEqual(await rules(executeBaseSwap(plan, { c, clock: agingClock(1) })), ["plan_expired"]);
  assert.equal(state.sent.length, 0);
  assert.equal(reserved(), before);
});

test("--json after a signed approval: never 'nothing was signed', the next step looks, and an approval still open goes to the owner", async () => {
  const stopped = async (receipts, clock) => {
    const { c } = fakeChain({ address: SENDER, receipts });
    const err = await executeBaseSwap(await planFor("usdc-to-eth"), { c, ...(clock ? { clock } : {}) }).catch((e) => e);
    return jsonOf(["swap"], err);
  };
  const reset = await stopped(["success", "success"], agingClock(1));
  assert.deepEqual([reset.sato_agent.result, reset.sato_agent.error.code], ["refused", "plan_expired"]);
  assert.doesNotMatch(JSON.stringify(reset), NOTHING_HAPPENED);
  assert.match(reset.sato_agent.error.message, /already signed the USDC approval.*The swap was not signed\. The USDC approval granted for this swap was set back to 0/s);
  assert.deepEqual([reset.sato_agent.next.action, reset.sato_agent.next.args], ["check_outcome", ["history", "--since", "24h", "--json"]]);
  const open = await stopped(["success", "revert"], agingClock(1));
  assert.doesNotMatch(JSON.stringify(open), NOTHING_HAPPENED);
  assert.match(open.sato_agent.error.message, /may still spend up to 100000000 base units of USDC/);
  assert.deepEqual([open.sato_agent.next.by, open.sato_agent.next.action, open.sato_agent.next.args], ["owner", "allowance_open", null]);
  // The swap itself reverted, and the reset failed too: a plain error whose short sentence would lose the warning.
  const reverted = await stopped(["success", "revert", "revert"]);
  assert.match(reverted.sato_agent.error.message, /may still spend up to 100000000 base units of USDC/);
  assert.equal(reverted.sato_agent.next.action, "allowance_open");
  assert.doesNotMatch(JSON.stringify(reverted), /The swap was not signed/);
  // Refused by the node, after it was handed the signed swap: not proof, so it is like any other unknown outcome.
  const rejected = await stopped(["success", "reject"]);
  assert.deepEqual([rejected.sato_agent.result, rejected.sato_agent.next.action], ["unknown", "check_outcome"]);
  assert.match(rejected.sato_agent.error.message, /already signed the USDC approval/);
  assert.doesNotMatch(JSON.stringify(rejected), NOTHING_HAPPENED);
  // Unknown: the swap may still use the approval. It says so, and the next step only looks.
  const unknown = await stopped(["success", "nonce"]);
  assert.deepEqual([unknown.sato_agent.result, unknown.sato_agent.next.action], ["unknown", "check_outcome"]);
  assert.match(unknown.sato_agent.error.message, /already signed the USDC approval/);
  // Nothing signed at all: the refusal may be run again, as before.
  const { c } = fakeChain({ address: SENDER });
  const early = jsonOf(["swap"], await executeBaseSwap(await planFor("eth-to-usdc"), { c, clock: agingClock(1) }).catch((e) => e));
  assert.equal(early.sato_agent.next.action, "run_again_later");
});

test("an allowance that was already there is not reset when the plan expires", async () => {
  const plan = await planFor("usdc-to-weth", { allowance: 500_000_000n, editSim: (s) => s.result[0].calls.shift() });
  const { c, state } = fakeChain({ address: SENDER, allowance: 500_000_000n });
  assert.deepEqual(await rules(executeBaseSwap(plan, { c, clock: agingClock(1) })), ["plan_expired"]);
  assert.equal(state.sent.length, 0);
  assert.equal(state.allowance, 500_000_000n);
});

test("a plan still fresh when the swap is signed goes through (the clock is read twice)", async () => {
  const plan = await planFor("usdc-to-weth", { allowance: 500_000_000n, editSim: (s) => s.result[0].calls.shift() });
  const { c } = fakeChain({ address: SENDER, allowance: 500_000_000n, receipts: [{ status: "success", logs: [transferLog(WETH_BASE, KYBER_ROUTER_BASE, SENDER, 40_000_000_000_000_000n)] }] });
  let reads = 0;
  const out = await executeBaseSwap(plan, { c, clock: () => (reads++, Date.now()) });
  assert.equal(reads, 2);
  assert.equal(out.received.asset, "WETH");
});

const { paths, withLock } = await import("../src/store.js");

test("a swap runs under the base-swap lock, and the lock is let go on success and on failure", async () => {
  const lockFile = paths.lock("base-swap");
  const seen = [];
  const plan = await planFor("usdc-to-eth");
  const { c } = fakeChain({ address: SENDER, receipts: ["success", "revert", "success"] });
  await assert.rejects(executeBaseSwap(plan, { c, readAllowance: async () => (seen.push(existsSync(lockFile)), 0n) }), /transaction reverted/);
  assert.ok(seen.length > 0 && seen.every(Boolean), "the lock was held while the swap ran");
  assert.equal(existsSync(lockFile), false, "released after a failure");
  const plan2 = await planFor("eth-to-usdc");
  const chain2 = fakeChain({ address: SENDER, receipts: [{ status: "success", logs: [transferLog(USDC, KYBER_ROUTER_BASE, SENDER, 24_840_000n)] }] });
  await executeBaseSwap(plan2, { c: chain2.c });
  assert.equal(existsSync(lockFile), false, "released after a success");
});

test("while another swap holds the lock a second one waits, then gives up with nothing reserved or sent", async () => {
  const before = reserved();
  const plan = await planFor("usdc-to-eth");
  const { c, state } = fakeChain({ address: SENDER });
  await withLock(
    async () => {
      await assert.rejects(executeBaseSwap(plan, { c, lockWaitMs: 150 }), /another base-swap is in progress/);
    },
    { name: "base-swap" },
  );
  assert.equal(state.sent.length, 0);
  assert.equal(reserved(), before);
});

test("two swaps started together do not interleave: approve, swap, then the next approve, swap", async () => {
  const planA = await planFor("usdc-to-eth");
  const planB = await planFor("usdc-to-weth");
  const spend = { status: "success", spends: 100_000_000n };
  const { c, state } = fakeChain({ address: SENDER, receipts: ["success", spend, "success", spend] });
  // receipts take real time, so without the lock the two swaps would overlap
  const waitForReceipt = c.pub.waitForTransactionReceipt;
  c.pub.waitForTransactionReceipt = async (a) => (await new Promise((r) => setTimeout(r, 40)), waitForReceipt(a));
  const order = [];
  const tag = (p) => async (...a) => (order.push(p), state.allowance);
  const [a, b] = await Promise.allSettled([
    executeBaseSwap(planA, { c, readAllowance: tag("A") }),
    executeBaseSwap(planB, { c, readAllowance: tag("B") }),
  ]);
  assert.equal(a.status, "fulfilled", a.reason?.message);
  assert.equal(b.status, "fulfilled", b.reason?.message);
  const kinds = state.sent.map((t) => (t.to === USDC ? `approve ${decodeFunctionData({ abi: erc20Abi, data: t.data }).args[1]}` : `swap ${t.data === planA.tx.data ? "A" : "B"}`));
  assert.equal(kinds.length, 4);
  assert.match(kinds[0], /^approve 100000000/);
  assert.match(kinds[1], /^swap [AB]/);
  assert.match(kinds[2], /^approve 100000000/);
  assert.match(kinds[3], /^swap [AB]/);
  assert.notEqual(kinds[1], kinds[3], "each swap ran once");
  // every read of the first swap came before any read of the second
  assert.equal(order.filter((x, i) => x !== order[i - 1]).length, 2, `the swaps never alternate: ${order.join("")}`);
});

test("the published rate is the pair's own: USDC <-> ETH is 0.15% whatever tier Sato Hub names, and less when it names a cheaper one", async () => {
  // Say `bps` AND write the same rate into the router call, so only the published rate is left to compare with.
  const at = async (bps, tier) => (await withFee("usdc-to-eth", (d) => (d.feeAmounts = [BigInt(bps)]), { edit: (r) => { r.sato_fee_bps = bps; if (tier !== undefined) r.sato_fee_tier = tier; } })).plan;
  const plan = await at(15, "major");
  assert.deepEqual([plan.fee.bps, plan.fee.tier, told(plan)], [15, "major", []]);
  assert.equal(evm.summarizeBaseSwapPlan(plan).sato_fee.percent, "0.15%");
  assert.equal(evm.tierOf(parseIntent({ from: "USDC", to: "ETH", amount: "1", slippageBps: 50 })), "major");
  assert.deepEqual(told(await at(75)), [["fee_above_tier_at_75bps", "high"]]);
  assert.deepEqual(told(await at(250, "major")), [["fee_above_tier_at_250bps", "high"]]);
  // Priced as a "token" trade: still held to the major pair's 0.15%, and shown as the major tier.
  const dear = await at(75, "token");
  assert.deepEqual([told(dear), dear.fee.tier, dear.fee.bps], [[["fee_above_tier_at_75bps", "high"]], "major", 75]);
  assert.match(dear.findings[0].message, /0\.75%.*published rate for it is 0\.15%/);
  assert.deepEqual(told(await at(15, "token")), []);
  // Priced as "stable" (0.03%): then 0.15% is above what it says it charges.
  assert.deepEqual(told(await at(15, "stable")), [["fee_above_tier_at_15bps", "high"]]);
});

test("fixtures are the recorded ones", () => {
  assert.ok(FIXTURES.endsWith("fixtures/swap-evm/"));
  assert.equal(recordedSimulation("usdc-to-eth").result[0].calls.length, 2);
});
