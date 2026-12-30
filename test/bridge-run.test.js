// The bridge orchestrator (src/bridge/run.js), offline: Sato Hub, the order check (src/bridge/dln.js has its own suite and is injected
// here), the chain, the simulation and deBridge's status API are all fakes. Nothing signs for real and no network is touched.

import assert from "node:assert/strict";
import { chmodSync, readFileSync } from "node:fs";
import test from "node:test";
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionData, getAddress } from "viem";
import { NOTHING_HAPPENED, freshHome, jsonOf, raisesInForce, writeOldPolicy } from "./helpers.js";
import { fakeChain, sealAs, signedLimits, topicAddr, transferLog, withSigner } from "./swap-evm-helpers.js";

freshHome();
const { addresses } = await import("../src/wallet.js");
const { setPolicy: setPolicyAt, bridgesEnabled, loadPolicy } = await import("../src/policy.js");
const setPolicy = raisesInForce(setPolicyAt);
const { paths } = await import("../src/store.js");
const { Refused, NeedsApproval, Pending } = await import("../src/errors.js");
const { PriceUnavailable } = await import("../src/price.js");
const { NATIVE_PLACEHOLDER, evmChain } = await import("../src/chains.js");
const { entries, actions, spentLast24h, record, VALUE_KINDS } = await import("../src/ledger.js");
const { openAllowances } = await import("../src/overview/ledger.js");
const B = await import("../src/bridge/run.js");
const { reconcile, reconcileLines } = await import("../src/reconcile.js");

const { DLN_SOURCE } = B;
const USDC_BASE = evmChain("base").stables.USDC.address;
const USDC_ARB = evmChain("arbitrum").stables.USDC.address;
const MAKER = getAddress("0x121cdcc80987a28ed4a8f8b1e1b733936d9113eb"); // the maker of the real order in the receipt fixture
await sealAs(MAKER);
const FIX_FEE = 10n ** 15n; // 0.001 ETH, as measured on Base
const ORDER_ID = "0xbe37408a454f92f13f34219a03316bcc0fed84183c89d8507c027c716ccb1c62";
const HINT_ID = "0x45c4d355d84d42f716d4d94af9b83b02cead4ed556330da3ec486bb3064fa981";
const ZERO = "0x0000000000000000000000000000000000000000";
const KNOWN_TAKER = "0x555ce236c0220695b68341bc48c68d52210cc35b"; // a deBridge solver seen on live orders (src/chains.js)

const setup = (extra = {}) => setPolicy({ chains: "arbitrum,base,bnb,polygon,solana", perTx: "5000", perDay: "20000", approval: "auto", bridges: "on", ...extra });
setup();

const rulesOf = async (p) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof Refused) return e.refusals.map((r) => r.rule);
    throw e;
  }
  return [];
};
const usdcUnits = (n) => BigInt(Math.round(n * 1e6));
const ethPrice = (usd) => async (asset) => ({ asset, usd, updated_at: "2026-10-16T00:00:00Z", age_s: 20, source: "chainlink:test" });

/**
 * A CreatedOrder log as DlnSource emits it (the real ABI), for an order whose wallet outflow (OrderCreation.giveAmount) is `give`: the
 * event's own giveAmount is what is left after deBridge's percent fee (4 bps) and the affiliate fee (25 bps) come out, as on a real order.
 */
function createdOrderLog({ maker = MAKER, give, take, orderId = ORDER_ID, fixFee = FIX_FEE, recipient = MAKER, chainOutId = 42161n, takeToken = USDC_ARB }) {
  const ev = B.CREATED_ORDER_EVENT[0];
  const percentFee = (give * 4n) / 10_000n;
  const affiliate = (give * 25n) / 10_000n;
  const order = {
    makerOrderNonce: 1n,
    makerSrc: maker,
    giveChainId: 8453n,
    giveTokenAddress: USDC_BASE,
    giveAmount: give - percentFee - affiliate,
    takeChainId: chainOutId,
    takeTokenAddress: takeToken,
    takeAmount: take,
    receiverDst: recipient,
    givePatchAuthoritySrc: maker,
    orderAuthorityAddressDst: maker,
    allowedTakerDst: KNOWN_TAKER,
    allowedCancelBeneficiarySrc: "0x",
    externalCall: "0x",
  };
  const affiliateFee = `0x${"cEE53Eb001d4d1743EF9df333Dcf45bC38622bE9".toLowerCase()}${affiliate.toString(16).padStart(64, "0")}`;
  return {
    address: DLN_SOURCE.toLowerCase(),
    topics: encodeEventTopics({ abi: B.CREATED_ORDER_EVENT, eventName: "CreatedOrder" }),
    data: encodeAbiParameters(ev.inputs, [order, orderId, affiliateFee, fixFee, percentFee, 0, "0x"]),
  };
}

/**
 * One bridge world: Sato Hub's answer, the order check, a fake chain and a simulation. `o` overrides: give/take (base units),
 * tokenIn/tokenOut ("USDC"|"ETH"), chain/chainOut, receipts, logOrder (put a CreatedOrder log in the order receipt), etc.
 */
function world(o = {}) {
  const chain = o.chain ?? "base";
  const chainOut = o.chainOut ?? "arbitrum";
  const give = o.give ?? usdcUnits(1000);
  const take = o.take ?? usdcUnits(997.5);
  const native = o.native ?? false;
  const fee = o.fixFee ?? FIX_FEE;
  const value = fee + (native ? give : 0n);
  const seen = { hub: [], verify: [], sim: [], status: [] };
  const tokenIn = native ? ZERO : evmChain(chain).stables.USDC.address;
  const tokenOut = o.tokenOut ?? evmChain(chainOut).stables.USDC.address;
  const response = () => ({
    mode: "build-tx",
    chain: evmChain(chain).hubName,
    chain_out: evmChainName(chainOut),
    venue: "debridge",
    token_in: tokenIn,
    token_out: tokenOut,
    amount_in: give.toString(),
    amount_out: take.toString(),
    sato_fee_bps: 25,
    sato_fee_tier: "cross_chain",
    sato_fee_recipient: "0xcEE53Eb001d4d1743EF9df333Dcf45bC38622bE9",
    simulation: { ok: true },
    bridge: { protocol: "debridge-dln", order_id: HINT_ID, fix_fee_wei: fee.toString(), take_amount: take.toString(), allowed_taker_dst: KNOWN_TAKER },
    tx: { to: o.txTo ?? DLN_SOURCE, data: `0xb9303701${"00".repeat(64)}`, value: value.toString(), chain_id: evmChain(chain).chainId, approval_target: DLN_SOURCE },
    meta: { signature: { alg: "EdDSA", kid: "test", sig: "x", signed_at: new Date(o.signedAt ?? Date.now()).toISOString() } },
    ...(o.responseExtra ?? {}),
  });
  const facts = () => ({ order: {}, orderIdHint: HINT_ID, giveAmount: give, takeAmount: take, fixFeeWei: fee, value, feeBps: 25, feeAmount: (give * 25n) / 10_000n, approvalSpender: DLN_SOURCE, allowedTakerDst: KNOWN_TAKER, ...(o.factsExtra ?? {}) });
  const logOrder = o.logOrder ?? true;
  const orderReceipt = { status: o.orderStatus ?? "success", logs: logOrder ? [createdOrderLog({ give, take })] : [], spends: native ? undefined : give };
  const receipts = o.receipts ?? (native ? [orderReceipt] : ["success", orderReceipt]);
  const { c, state } = fakeChain({ address: MAKER, allowance: o.allowance ?? 0n, receipts, chainKey: chain === "base" ? undefined : chain, balance: 10n ** 21n, ...(o.chainOpts ?? {}) });
  const nativeOut = native ? give + fee : fee;
  const deps = {
    c,
    callTool: async (name, args) => {
      seen.hub.push({ name, args });
      return o.hubReply ? o.hubReply(response()) : { structured: response(), isError: false };
    },
    verifySignature: o.verifySignature ?? (async () => ({ ok: true })),
    verifyDlnTx: async (args) => {
      seen.verify.push(args);
      if (o.verifyThrows) throw o.verifyThrows;
      return facts();
    },
    readFixFee: async () => (o.readFee ? o.readFee() : fee),
    oraclePrice: o.oraclePrice ?? ethPrice(2500),
    simulate: async ({ calls, taker }) => {
      seen.sim.push(calls);
      if (o.simulate) return o.simulate(calls, taker);
      return [
        {
          calls: calls.map((call) => {
            if (call.data.startsWith("0x095ea7b3")) return { status: "0x1", gasUsed: "0x10000", logs: [] };
            const logs = [transferLog(NATIVE_PLACEHOLDER, MAKER, DLN_SOURCE, nativeOut), ...(native ? [] : [transferLog(tokenIn, MAKER, DLN_SOURCE, give)])];
            return { status: "0x1", gasUsed: "0x30000", logs };
          }),
        },
      ];
    },
    fetch: o.fetch,
    ...(o.deps ?? {}),
  };
  return { deps: withSigner(deps), state, seen, give, take, fee, c };
}
const evmChainName = (k) => (k === "solana" ? "Solana" : evmChain(k).hubName);
const req = (o = {}) => ({ chain: "base", toChain: "arbitrum", asset: "USDC", amount: "1000", ...o });

test("the owner's stop, at every moment of a bridge: before and after the approval, and between the approval and the order", async () => {
  const { signedFirst, sweep, stoppedThenResumed, counted } = await import("./stop-helpers.js");
  setup({ perDay: "none" });
  const attempt = async () => {
    const w = world();
    const { prepared } = await B.runBridge(req(), {}, w.deps);
    return { run: () => prepared.execute(), ...counted(w.c, w.state) };
  };
  const { list, runs } = await sweep(attempt);
  assert.deepEqual(list, ["refused 0/0", "refused 0/0", "pending 1/0", "refused 1/1", "pending 2/1", "ok 2/2"]);
  assert.match(runs[3].err.message, /approv/i, "the refusal says what the first step did");
  assert.equal(runs[3].counted, 0);
  assert.ok(runs[4].counted >= 1000, "a signed order stays counted");
  // Signed and not sent, the approval (2) or the order (4): nothing says that it could still land or use the allowance.
  const { textOf } = await import("../src/errors.js");
  const { findCommand } = await import("../src/commands.js");
  const print = (err) => textOf(err, err.message, { command: findCommand(["bridge"]) });
  for (const n of [2, 4]) assert.doesNotMatch(print(runs[n].err), /may still land|outcome is not known|may still use|may have gone through/, `run ${n}`);
  assert.match(print(runs[2].err), /The approval was signed and not sent, so it opened no allowance\./);
  assert.match(print(runs[4].err), /signed and not sent, so it did not use the approval\./);
  const open = runs[4].rows.filter((r) => r.allowance === "left_open").at(-1);
  assert.ok(open, "the open approval is in the ledger");
  assert.ok(BigInt(open.allowance_left_units) > 0n && open.allowance_token && open.allowance_spender, JSON.stringify(open));
  assert.equal(open.allowance_reason, "the order was signed and not sent, so it did not use the approval");
  await stoppedThenResumed(attempt);
  await signedFirst(attempt, [0, 1], { reset: true });
  setup();
});

test("the bridge is a value kind; bridges are on unless the owner turned them off, in a policy that never named them too", () => {
  assert.ok(VALUE_KINDS.includes("bridge"));
  const p = loadPolicy();
  assert.equal(p.bridges_off, false);
  assert.equal(bridgesEnabled(p), true);
  assert.equal(bridgesEnabled({ chains: ["base"] }), true);
  assert.equal(bridgesEnabled({ chains: ["base"], bridges_off: false }), true);
  assert.equal(bridgesEnabled({ chains: ["base"], bridges_off: true }), false);
});

test("an owner's bridges off survives other edits; turning them on is a raise and the refusal says how", async () => {
  writeOldPolicy({ ...loadPolicy(), bridges_off: true });
  const other = setPolicy({ perTx: "4000" });
  assert.equal(other.policy.bridges_off, true, "still off");
  assert.equal(other.raised, false);
  const w = world();
  const err = await B.runBridge(req(), {}, w.deps).catch((e) => e);
  assert.equal(err.refusals[0].rule, "bridges_not_enabled");
  assert.match(err.refusals[0].message, /`sato-agent policy set --bridges on`/);
  assert.equal(w.seen.hub.length, 0);
  const on = setPolicy({ bridges: "on" });
  assert.equal(on.raised, true);
  assert.ok(on.raises.includes("bridges turned on"));
  setup();
});

test("turning bridges off is plain, turning them back on is a raise", () => {
  const off = setPolicy({ bridges: "off" });
  assert.equal(off.policy.bridges_off, true);
  assert.equal(off.raised, false);
  const stillOff = setPolicy({ perTx: "5000" });
  assert.equal(stillOff.policy.bridges_off, true, "a change to something else keeps the choice");
  const on = setPolicy({ bridges: "on" });
  assert.equal(on.raised, true);
  assert.ok(on.raises.includes("bridges turned on"));
  assert.throws(() => setPolicy({ bridges: "maybe" }), /--bridges must be one of: on, off/);
});

test("bridges off: refused before anything is asked of anyone", async () => {
  setPolicy({ bridges: "off" });
  const w = world();
  assert.deepEqual(await rulesOf(B.runBridge(req(), {}, w.deps)), ["bridges_not_enabled"]);
  assert.equal(w.seen.hub.length, 0, "Sato Hub is not asked");
  setPolicy({ bridges: "on" });
});

test("a source this version cannot read is refused with the plain reason, before the policy or the network", async () => {
  const w = world();
  for (const [chain, words] of [["bnb", /contract this kit does not read yet/], ["solana", /cannot read deBridge's Solana transactions yet/]]) {
    await assert.rejects(B.runBridge(req({ chain, toChain: "base" }), {}, w.deps), (e) => e instanceof Refused && e.refusals[0].rule === "bridge_source_unsupported" && words.test(e.refusals[0].message));
  }
  assert.equal(w.seen.hub.length, 0);
});

test("a destination outside the policy's chains is refused; so is a source outside it", async () => {
  setup({ chains: "base" });
  const w = world();
  assert.deepEqual(await rulesOf(B.runBridge(req(), {}, w.deps)), ["chain_not_allowed"]);
  assert.deepEqual(await rulesOf(B.runBridge(req({ chain: "arbitrum", toChain: "base" }), {}, w.deps)), ["chain_not_allowed"]);
  assert.equal(w.seen.hub.length, 0);
  setup({ chains: "arbitrum,base,bnb,polygon,solana" });
});

test("ask mode: the owner's yes comes before Sato Hub is asked (exit 5); the code then runs the bridge", async () => {
  setup({ approval: "ask" });
  const w = world();
  const err = await B.runBridge(req(), {}, w.deps).catch((e) => e);
  assert.ok(err instanceof NeedsApproval);
  assert.equal(err.intent.cmd, "bridge");
  assert.equal(err.intent.recipient, MAKER, "the intent names where the funds go");
  assert.equal(err.intent.fee_max_bps, 25);
  assert.equal(w.seen.hub.length, 0, "no quote, so no public record at Sato Hub");
  const run = await B.runBridge(req(), { approve: err.approval.code }, w.deps);
  assert.equal(run.prepared.confirm?.length ?? 0, 0);
  const done = await run.prepared.execute();
  assert.equal(done.state, "sent");
  // a used code does not work twice
  await assert.rejects(B.runBridge(req(), { approve: err.approval.code }, world().deps), /already used|not found/);
  setup({ approval: "auto" });
});

test("auto mode, low cost: the bridge runs: exact approval, the order, the id from the CreatedOrder log, the ledger says sent", async () => {
  const before = entries().length;
  const w = world();
  const { prepared } = await B.runBridge(req(), {}, w.deps);
  const d = prepared.display;
  assert.equal(d.arrives.amount, "997.5");
  assert.equal(d.arrives.exact, true);
  assert.equal(d.fix_fee.amount, "0.001");
  assert.equal(d.cost.usd, 5);
  assert.equal(d.cost.pct, 0.5);
  assert.equal(d.recipient.address, MAKER);
  assert.equal(d.approval.exact, true);
  const done = await prepared.execute();
  assert.equal(done.state, "sent");
  assert.equal(done.order_id, ORDER_ID, "read from the receipt's CreatedOrder event, not Sato Hub's hint");
  assert.equal(done.order_id_source, "log");
  assert.deepEqual(done.warnings.filter((x) => /differs/.test(x)).length, 1, "Sato Hub's differing hint is noted");
  assert.equal(done.allowance, "none_left");
  // approve (exact, to DlnSource), then the order with the fixed fee as value
  assert.equal(w.state.sent.length, 2);
  assert.match(w.state.sent[0].data, /^0x095ea7b3/);
  assert.equal(w.state.sent[0].to.toLowerCase(), USDC_BASE.toLowerCase());
  assert.ok(w.state.sent[0].data.toLowerCase().includes(DLN_SOURCE.slice(2).toLowerCase()));
  assert.equal(BigInt(`0x${w.state.sent[0].data.slice(-64)}`), w.give, "the approval is for exactly the amount");
  assert.equal(w.state.sent[1].to.toLowerCase(), DLN_SOURCE.toLowerCase());
  assert.equal(w.state.sent[1].value, FIX_FEE);
  // the ledger
  const rows = entries().slice(before).filter((e) => e.kind === "bridge" || (e.id && e.status));
  const row = actions().find((a) => a.kind === "bridge" && a.order_id === ORDER_ID);
  assert.equal(row.status, "sent");
  assert.equal(row.chain, "base");
  assert.equal(row.chain_out, "arbitrum");
  assert.equal(row.asset_in, "USDC");
  assert.equal(row.asset_out, "USDC");
  assert.equal(row.fix_fee_wei, FIX_FEE.toString());
  assert.equal(row.take_amount, "997.5");
  assert.equal(row.usd, 1002.5);
  assert.equal(row.order_id_source, "log");
  assert.equal(row.recipient, MAKER);
  assert.ok(row.tx && row.approve_tx && row.explorer.includes("basescan.org/tx/"));
  assert.deepEqual(rows.filter((e) => e.step).map((e) => e.status), ["approval_signed", "approved", "signed"]);
  assert.deepEqual(rows.filter((e) => e.step && e.tx).map((e) => Number.isSafeInteger(e.tx_nonce)), [true, true], "both signed lines carry their nonce, for `reconcile`");
  assert.ok(spentLast24h().usd >= 1002.5);
});

test("the request to Sato Hub: build-tx, debridge, no slippage, the bot's own address, the owner label, markers not symbols", async () => {
  const w = world();
  await B.runBridge(req(), { dryRun: true }, w.deps);
  const a = w.seen.hub[0].args;
  assert.equal(w.seen.hub[0].name, "onchain_agent_swap");
  assert.deepEqual(
    { mode: a.mode, chain_in: a.chain_in, chain_out: a.chain_out, venue: a.venue, slippage_bps: a.slippage_bps, recipient_owner: a.recipient_owner, response_format: a.response_format },
    { mode: "build-tx", chain_in: "Base", chain_out: "Arbitrum", venue: "debridge", slippage_bps: 0, recipient_owner: "self", response_format: "json" },
  );
  assert.equal(a.token_in, USDC_BASE);
  assert.equal(a.token_out, USDC_ARB);
  assert.equal(a.amount_in, "1000000000");
  assert.equal(a.taker, MAKER);
  assert.equal(a.recipient, MAKER);
  assert.ok(!("referrer" in a), "a bridge carries no referral address");
  // the order check got the intent and the onchain fee
  const v = w.seen.verify[0];
  assert.equal(v.fixFeeWei, FIX_FEE);
  assert.equal(v.intent.amountIn, 1_000_000_000n);
  assert.equal(v.intent.chainOut, "arbitrum");
  assert.equal(v.intent.recipient, MAKER);
  // native in, Solana out: zero address and the system address, the bot's own Solana address
  const n = world({ native: true, give: 5n * 10n ** 17n, take: usdcUnits(1200), tokenOut: B.DEBRIDGE_NATIVE_SOLANA, chainOut: "solana", deps: {} });
  const sol = await B.runBridge(req({ toChain: "solana", asset: "ETH", amount: "0.5", receive: "SOL" }), { dryRun: true }, { ...n.deps, oraclePrice: ethPrice(2500) }).catch((e) => e);
  const b = n.seen.hub[0].args;
  assert.equal(b.token_in, ZERO);
  assert.equal(b.token_out, B.DEBRIDGE_NATIVE_SOLANA);
  assert.equal(b.chain_out, "Solana");
  assert.equal(b.recipient, addresses().solana);
  assert.equal(b.recipient_owner, "self");
  assert.ok(sol.prepared || sol instanceof Error);
});

test("a bridge costing more than 3% needs the owner's yes while trade warnings ask (the default), in auto mode too; the code covers a quote that moves a point or two, and a cost past its ceiling asks again", async () => {
  // 1000 USDC, 0.001 ETH ($2.50), arrives 960: cost $42.5 = 4.24% of $1002.50
  const mk = (take) => world({ take: usdcUnits(take) });
  const w = mk(960);
  const err = await B.runBridge(req(), {}, w.deps).catch((e) => e);
  assert.ok(err instanceof NeedsApproval);
  assert.deepEqual(err.intent.confirm_reasons, ["bridge_cost_over_3_pct"]);
  assert.equal(err.cost_ceiling_pct, 7, "4.24% rounds up to 5, plus 2 points of slack");
  assert.match(err.message, /covers the bridge at a cost of up to 7%/);
  assert.match(err.reasons[0], /costs 4\.24% of what it moves/);
  assert.equal(w.seen.hub.length, 1, "the cost is only known from the order");
  // dry run: no approval asked, reported
  const dry = await B.runBridge(req(), { dryRun: true }, mk(960).deps);
  assert.equal(dry.prepared.display.confirm_reasons.length, 1);
  assert.match(B.bridgeLines(dry.prepared.display).join("\n"), /Needs the owner's approval before it is signed, because: this bridge costs 4\.24%/);
  // the quote moved from 4.24% to 5.24% between the yes and the run (the field report's 48% -> 49%): the same code still covers it
  const moved = await B.runBridge(req(), { approve: err.approval.code }, mk(950).deps);
  assert.equal((await moved.prepared.execute()).state, "sent");
  // a cost past the ceiling is not covered: the owner is asked again, with the new figure and a new ceiling, and the old code stays unused
  const e2 = await B.runBridge(req(), {}, mk(960).deps).catch((e) => e);
  assert.ok(e2 instanceof NeedsApproval);
  const stale = await B.runBridge(req(), { approve: e2.approval.code }, mk(900).deps).catch((e) => e);
  assert.ok(stale instanceof NeedsApproval, "a yes at 4.24% (ceiling 7%) does not cover 10.2%");
  assert.equal(stale.cost_ceiling_pct, 13);
  assert.match(stale.reasons[0], /costs 10\.2\d*% of what it moves/);
  // the old code was not spent by the refused run: it still covers the original quote
  const still = await B.runBridge(req(), { approve: e2.approval.code }, mk(960).deps);
  assert.equal((await still.prepared.execute()).state, "sent");
});

test("a native-coin bridge from Polygon is refused before anyone is asked, with the way round it (deBridge sends POL through a contract the kit does not read)", async () => {
  const w = world({ native: true, chain: "polygon", deps: {} });
  const err = await B.runBridge(req({ chain: "polygon", asset: "POL", amount: "10", receive: "ETH" }), {}, w.deps).catch((e) => e);
  assert.ok(err instanceof Refused, String(err));
  assert.equal(err.refusals[0].rule, "bridge_source_asset_unsupported");
  assert.match(err.refusals[0].message, /swap the POL to USDC \(swap --chain polygon --from POL --to USDC --amount <n>\), then bridge the USDC/);
  assert.equal(w.seen.hub.length, 0, "Sato Hub is not asked");
  assert.deepEqual(B.NATIVE_SOURCE_CHAINS, ["base", "arbitrum", "ethereum", "optimism"]);
});

test("USDT is not a bridge source on any chain: refused before anyone is asked, with the way round it (deBridge sends it through a contract the kit does not read)", async () => {
  setup({ chains: "arbitrum,base,ethereum,optimism,polygon" });
  for (const chain of ["arbitrum", "polygon", "ethereum", "optimism"]) {
    const w = world({ chain, chainOut: "base" });
    const err = await B.runBridge(req({ chain, toChain: "base", asset: "USDT", amount: "10" }), {}, w.deps).catch((e) => e);
    assert.ok(err instanceof Refused, String(err));
    assert.equal(err.refusals[0].rule, "bridge_source_asset_unsupported", chain);
    assert.match(err.refusals[0].message, new RegExp(`swap --chain ${chain} --from USDT --to USDC --amount <n>\\), then bridge the USDC`), chain);
    assert.equal(w.seen.hub.length, 0, "Sato Hub is not asked");
    assert.equal(w.state.sent.length, 0, "nothing is signed");
  }
});

test("USDC bridges from Ethereum and Optimism, and to them, through the same checks as anywhere else", async () => {
  setup({ chains: "arbitrum,base,ethereum,optimism" });
  for (const [chain, chainOut] of [["ethereum", "base"], ["optimism", "base"], ["base", "ethereum"], ["base", "optimism"]]) {
    const w = world({ chain, chainOut });
    const { prepared } = await B.runBridge(req({ chain, toChain: chainOut }), {}, w.deps);
    assert.equal(prepared.display.approval.spender, DLN_SOURCE, `${chain} -> ${chainOut}`);
    assert.equal(w.seen.hub[0].args.chain_in, evmChain(chain).hubName);
    assert.equal((await prepared.execute()).state, "sent", `${chain} -> ${chainOut}`);
  }
});

test("every bridge source has a fixed-fee ceiling, and a fee over it is refused on Ethereum and Optimism", async () => {
  for (const chain of B.BRIDGE_SOURCES) assert.equal(typeof B.FIX_FEE_CEILING_WEI[chain], "bigint", chain);
  setup({ chains: "arbitrum,base,ethereum,optimism" });
  for (const chain of ["ethereum", "optimism"]) {
    const over = world({ chain, chainOut: "base", readFee: () => B.FIX_FEE_CEILING_WEI[chain] + 1n });
    assert.deepEqual(await rulesOf(B.runBridge(req({ chain, toChain: "base" }), {}, over.deps)), ["fix_fee_over_ceiling"], chain);
    assert.equal(over.state.sent.length, 0, chain);
  }
});

test("ETH bridges from Ethereum and Optimism: the value is the fee plus the amount, with no approval", async () => {
  setup({ chains: "arbitrum,base,ethereum,optimism" });
  const give = 5n * 10n ** 17n; // 0.5 ETH
  for (const chain of ["ethereum", "optimism"]) {
    const w = world({ chain, chainOut: "base", native: true, give, take: usdcUnits(1240), logOrder: false });
    const { prepared } = await B.runBridge(req({ chain, toChain: "base", asset: "ETH", amount: "0.5", receive: "USDC" }), {}, w.deps);
    assert.equal(prepared.display.approval, null, chain);
    assert.equal((await prepared.execute()).state, "sent", chain);
    assert.equal(w.state.sent.length, 1, chain);
    assert.equal(w.state.sent[0].value, give + FIX_FEE, chain);
  }
});

test("from Ethereum and Optimism the real order check (verifyDlnTx) decodes USDC and ETH orders, and refuses one for another token", async () => {
  setup({ chains: "arbitrum,base,ethereum,optimism" });
  const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/bridge/${name}.json`, import.meta.url), "utf8"));
  const abi = fixture("dln-create-salted-order-abi");
  const me = MAKER.toLowerCase();
  // A real Base order (test/fixtures/bridge) with the source chain's token and this wallet's address written in.
  const moved = (file, giveTokenAddress) => {
    const fx = fixture(file);
    const { args } = decodeFunctionData({ abi, data: fx.tx.data });
    const order = { ...args[0], receiverDst: me, givePatchAuthoritySrc: MAKER, orderAuthorityAddressDst: me, ...(giveTokenAddress ? { giveTokenAddress } : {}) };
    return { fx, order, data: encodeFunctionData({ abi, functionName: "createSaltedOrder", args: [order, ...args.slice(1)] }) };
  };
  for (const chain of ["ethereum", "optimism"]) {
    for (const native of [false, true]) {
      const usdc = evmChain(chain).stables.USDC.address;
      const b = moved(native ? "base-eth-to-arbitrum-usdc" : "base-usdc-to-arbitrum-usdc", native ? null : usdc);
      const { giveAmount: give, takeAmount: take } = b.order;
      const hubReply = (response) => ({ structured: { ...response, recipient: MAKER, amount_out: take.toString(), bridge: { ...response.bridge, take_amount: take.toString() }, tx: { ...response.tx, data: b.data } }, isError: false });
      const request = req({ chain, asset: native ? "ETH" : "USDC", amount: native ? "0.002" : "5", ...(native ? { receive: "USDC" } : {}) });
      const w = world({ chain, native, give, take, hubReply, deps: { verifyDlnTx: undefined } });
      const plan = await B.planBridge(request, w.deps);
      assert.equal(w.seen.verify.length, 0, "the stand-in order check is not used");
      assert.equal(w.seen.sim.length, 1, `${chain} ${native}`);
      assert.ok(plan);
      // The same order on the chain's side naming Base's USDC (or, for ETH, a token) is not what was asked for.
      const wrong = moved(native ? "base-eth-to-arbitrum-usdc" : "base-usdc-to-arbitrum-usdc", USDC_BASE);
      const bad = world({ chain, native, give, take, hubReply: (r) => ({ structured: { ...hubReply(r).structured, tx: { ...r.tx, data: wrong.data } }, isError: false }), deps: { verifyDlnTx: undefined } });
      assert.ok((await rulesOf(B.planBridge(request, bad.deps))).includes("bridge_give_mismatch"), `${chain} ${native}`);
    }
  }
});

test("a bridge that would deliver less than half of what it spends is flagged high, saying what the fixed fee is; nothing goes out without the yes", async () => {
  // 1 USDC + 0.001 ETH ($2.50): the fee swamps it
  const w = world({ give: usdcUnits(1), take: usdcUnits(0.8) });
  const err = await B.runBridge(req({ amount: "1" }), {}, w.deps).catch((e) => e);
  assert.ok(err instanceof NeedsApproval);
  assert.deepEqual(err.intent.confirm_reasons, ["bridge_cost_too_high"]);
  assert.deepEqual(err.warnings.map((x) => [x.code, x.severity]), [["bridge_cost_too_high", "high"]]);
  assert.match(err.reasons[0], /would deliver \$0\.80 for the \$3\.50 it spends \(less than half\).*the fixed fee is about \$2\.50 on Base/);
  assert.equal(w.state.sent.length, 0);
  assert.equal(entries().filter((e) => e.status === "submitted" && e.kind === "bridge" && e.amount_in === "1").length, 0, "nothing reserved");
});

test("an unpriced coin needs the owner's yes in auto mode, and says what it cannot price", async () => {
  const none = async () => {
    throw new PriceUnavailable("stale");
  };
  const w = world({ oraclePrice: none });
  const err = await B.runBridge(req(), {}, w.deps).catch((e) => e);
  assert.ok(err instanceof NeedsApproval);
  assert.deepEqual(err.intent.confirm_reasons, ["bridge_unpriced_native"]);
  assert.match(err.reasons[0], /no independent price for ETH on Base/);
  // approved, it runs, and the ledger keeps what is priced (the stablecoin leg) as the spend
  const ok = await B.runBridge(req(), { approve: err.approval.code }, world({ oraclePrice: none }).deps);
  const done = await ok.prepared.execute();
  assert.equal(done.usd, 1000, "only the priced leg counts, never zero for the whole");
});

test("limits are shared with swaps and sends: a spend already counted leaves less room, and a bridge counts for the next send", async () => {
  setup({ perDay: "1100" });
  const room = spentLast24h().usd;
  record({ kind: "send", status: "submitted", chain: "base", usd: 1100 - room - 500, to: "0x1" });
  const w = world();
  assert.deepEqual(await rulesOf(B.runBridge(req(), {}, w.deps)), ["max_usd_per_day"]);
  assert.equal(w.state.sent.length, 0);
  setup({ perDay: "20000", perTx: "100" });
  assert.deepEqual(await rulesOf(B.runBridge(req(), {}, world().deps)), ["max_usd_per_tx"], "the per-transaction limit is checked before anything is asked");
  setup({ perTx: "5000" });
});

test("a revert gives the reservation back and sets the approval back to 0", async () => {
  const w = world({ receipts: ["success", { status: "revert", logs: [] }, "success"] });
  const { prepared } = await B.runBridge(req(), {}, w.deps);
  const before = spentLast24h().usd;
  await assert.rejects(prepared.execute(), /reverted.*basescan|transaction reverted/);
  assert.equal(spentLast24h().usd, before - 0, "nothing was reserved by this attempt that stays counted");
  const row = actions().filter((a) => a.kind === "bridge").at(-1);
  assert.equal(row.status, "failed");
  assert.equal(w.state.sent.length, 3, "approve, order, then approve(0)");
  assert.equal(BigInt(`0x${w.state.sent[2].data.slice(-64)}`), 0n);
});

test("a node that will not estimate the order's gas after the approval was signed: the refusal says the approval was signed, not that nothing was", async () => {
  const w = world({ chain: "arbitrum", chainOut: "base", receipts: ["success", "success"], deps: { estimateRetryMs: 0 } });
  w.c.pub.estimateGas = async (tx) => {
    if (tx.data.startsWith("0x095ea7b3")) return 120_000n;
    throw new Error("execution reverted");
  };
  const { prepared } = await B.runBridge(req({ chain: "arbitrum", toChain: "base" }), {}, w.deps);
  const err = await prepared.execute().catch((e) => e);
  assert.ok(err instanceof Refused, err?.stack);
  assert.equal(err.refusals[0].rule, "gas_estimate_failed");
  assert.equal(w.state.sent.length, 2, "the approval, then its reset; never the order");
  assert.match(err.message, /the approval was signed, the bridge order was not/);
  assert.doesNotMatch(err.message, /nothing was signed/);
});

test("an order whose outcome is unknown stays counted and is pending (exit 4), with the approval left alone", async () => {
  const w = world({ receipts: ["success", "nonce"] });
  const { prepared } = await B.runBridge(req(), {}, w.deps);
  const before = spentLast24h().usd;
  const err = await prepared.execute().catch((e) => e);
  assert.ok(err instanceof Pending);
  assert.match(err.message, /Do NOT retry/);
  const row = actions().filter((a) => a.kind === "bridge").at(-1);
  assert.equal(row.status, "pending");
  assert.ok(row.tx);
  assert.ok(spentLast24h().usd >= before + 1002.5 - 0.01, "the spend stays counted");
  assert.equal(w.state.sent.length, 2, "no reset after an unknown outcome");
});

test("a node that refuses the signed order: the spend stays counted and pending, and the approval is left for it", async () => {
  const w = world({ receipts: ["success", "reject"] });
  const { prepared } = await B.runBridge(req(), {}, w.deps);
  const before = spentLast24h().usd;
  await assert.rejects(prepared.execute(), (e) => e instanceof Pending && /refused.*not proof.*sato-agent reconcile/s.test(e.message));
  assert.equal(actions().filter((a) => a.kind === "bridge").at(-1).status, "pending");
  assert.ok(spentLast24h().usd > before);
  assert.equal(w.state.sent.length, 2, "nothing is sent again");
  // Refused, and in a block all the same: the bridge goes on.
  const there = world({ receipts: ["success", "reject"], chainOpts: { landed: true } });
  await (await B.runBridge(req(), {}, there.deps)).prepared.execute();
  assert.equal(actions().filter((a) => a.kind === "bridge").at(-1).status, "sent");
});

const lastBridge = () => actions().filter((a) => a.kind === "bridge").at(-1);
const OWNER_CAN = `No command of this kit resets an approval. The owner can, with a transaction from this wallet that calls approve(${DLN_SOURCE}, 0) on that token contract`;

test("a held order says in its text which approval is open, for how much, to whom, and what the owner can do; the row has it, and so has `reconcile` once the order is proven failed", async () => {
  const other = `0x${"ce".repeat(32)}`;
  record({ kind: "register", status: "sent", chain: "base", tx: other, tx_nonce: 2 });
  const others = {};
  const w = world({ receipts: ["success", "reject"], chainOpts: { others } });
  const err = await (await B.runBridge(req(), {}, w.deps)).prepared.execute().catch((e) => e);
  assert.ok(err instanceof Pending);
  assert.equal(err.message.split("\n").at(-1), `The USDC approval made for this bridge may still be open, because the order may still land and use it: deBridge's DlnSource (${DLN_SOURCE}) may spend up to 1000 USDC (token contract ${USDC_BASE}). ${OWNER_CAN}; once that lands, an order still waiting can no longer go through. If the owner resets it outside this kit, \`sato-agent reconcile\` may not be able to prove that the order can never land, so the bridge can count toward the limit for the full 24 hours.`);
  const row = lastBridge();
  assert.deepEqual([row.status, row.allowance, row.allowance_left_units, row.allowance_spender, row.allowance_token], ["pending", "left_open", "1000000000", DLN_SOURCE, USDC_BASE]);
  assert.equal(jsonOf(["bridge"], err).sato_agent.next.action, "check_outcome");
  others[other] = 2;
  const res = await reconcile({ evm: () => w.c.pub });
  const words = `; its token approval may still be open: deBridge's DlnSource (${DLN_SOURCE}) may spend up to 1000 USDC (token contract ${USDC_BASE}). ${OWNER_CAN}.`;
  const spend = res.spends.find((s) => s.id === row.id);
  assert.equal(spend.status, "failed", spend.reason);
  assert.ok(spend.reason.endsWith(words), spend.reason);
  assert.ok(reconcileLines(res).some((l) => l.endsWith(words)));
  // `bridge status` says it too, once, however long the reason on the row is.
  const status = await B.bridgeStatus({ id: row.id }, { fetch: async () => assert.fail("a finished row is not asked about") });
  assert.match(status.bridges[0].plain, /^did not go out \(.+\); nothing is left in flight; its token approval may still be open: /);
  assert.ok(status.bridges[0].plain.endsWith(words), status.bridges[0].plain);
  assert.equal(status.bridges[0].plain.split("approval").length, words.split("approval").length, "said once");
  assert.ok(B.bridgeStatusLines(status).some((l) => l.endsWith(words)));
  // The bridge is over: nothing "may still use" the approval, and nothing has read it.
  assert.deepEqual([lastBridge().status, lastBridge().allowance], ["failed", "left_open"]);
  assert.match(lastBridge().allowance_reason, /^the order moved no money, so it did not use the approval; the approval has not been read since/);
});

test("`bridge status` names the approval of a failed bridge only when one was signed for it, landed, and was not set back to 0", async () => {
  const mk = (more) => {
    const { id } = record({ kind: "bridge", status: "submitted", chain: "base", chain_out: "arbitrum", asset_in: "USDC", amount_in: "10", token_in: USDC_BASE, asset_out: "USDC", take_amount: "9.5", usd: 10, to: DLN_SOURCE });
    for (const l of more) record({ id, ...l });
    return id;
  };
  const plain = async (more) => (await B.bridgeStatus({ id: mk(more) }, { fetch: async () => assert.fail("not asked") })).bridges[0].plain;
  const approve = { status: "approved", step: "approve", tx: "0xa1", approve_tx: "0xa1" };
  const signed = { status: "signed", step: "order", tx: "0xb2" };
  const failed = { status: "failed", reason: "x".repeat(200) };
  assert.match(await plain([approve, signed, failed]), /its token approval may still be open: deBridge's DlnSource/);
  assert.match(await plain([approve, signed, failed, { allowance: "reset_signed", allowance_tx: "0xc3" }]), /may still be open/, "a reset that was not seen in a block");
  assert.match(await plain([approve, failed, { allowance: "left_open", allowance_error: "no" }]), /may still be open/, "never signed, and the reset did not work");
  assert.doesNotMatch(await plain([approve, signed, failed, { allowance: "reset", allowance_tx: "0xc3" }]), /approval/);
  assert.doesNotMatch(await plain([failed]), /approval/, "none was signed");
  assert.doesNotMatch(await plain([{ status: "approval_signed", tx: "0xa1", approve_tx: "0xa1" }, { ...failed, tx: "0xa1", proof: "receipt_reverted", reconciled: true }]), /approval/, "the approval itself is what failed");
});

test("a held bridge that turns out to have gone through: `reconcile` and `bridge status` both stop calling its approval open, and neither calls it zero", async () => {
  const landed = async ({ hash }) => ({ transactionHash: hash, from: MAKER, status: "success", logs: [], blockNumber: 100n, blockHash: `0x${100n.toString(16).padStart(64, "0")}` });
  const settle = {
    reconcile: (w) => reconcile({ evm: () => ({ ...w.c.pub, getTransactionReceipt: landed }) }),
    "bridge status": (_w, id) => B.bridgeStatus({ id }, { fetch: async (url) => ({ status: 200, json: async () => (url.endsWith("/order-ids") ? { orderIds: [ORDER_ID] } : { status: "Fulfilled", orderId: ORDER_ID }) }) }),
  };
  for (const [name, run] of Object.entries(settle)) {
    const w = world({ receipts: ["success", "nonce"] });
    await assert.rejects((await B.runBridge(req(), {}, w.deps)).prepared.execute(), Pending);
    const { id, allowance } = lastBridge();
    assert.equal(allowance, "left_open");
    await run(w, id);
    const row = lastBridge();
    assert.ok(["sent", "filled"].includes(row.status), `${name}: ${row.status}`);
    assert.equal(row.allowance, "not_checked", name);
    assert.match(row.allowance_reason, /^the order went through after its approval was left for it; the approval has not been read since/, name);
  }
});

test("a replaced bridge order whose note cannot be written to the ledger is still held: exit 4, and its approval is not touched", async () => {
  const other = `0x${"ac".repeat(32)}`;
  for (const lasts of [false, true]) {
    const w = world({ receipts: ["success", "success"] });
    const { prepared } = await B.runBridge(req(), {}, w.deps);
    const wait = w.c.pub.waitForTransactionReceipt;
    w.c.pub.waitForTransactionReceipt = async (q) => {
      if (w.state.sent.length < 2) return wait(q);
      chmodSync(paths.ledger(), 0o400); // the disk refuses the next line
      return { transactionHash: other, status: "success", from: MAKER, blockNumber: 100n };
    };
    const prepare = w.c.wallet.prepareTransactionRequest;
    w.c.wallet.prepareTransactionRequest = async (q) => {
      if (!lasts) chmodSync(paths.ledger(), 0o600); // it was one bad write: a reset would go out
      return prepare(q);
    };
    let err;
    try {
      err = await prepared.execute().catch((e) => e);
    } finally {
      chmodSync(paths.ledger(), 0o600);
    }
    assert.ok(err instanceof Pending, `Pending, not ${err?.constructor?.name}: ${err?.message}`);
    assert.equal(err.details.replaced_by, other);
    assert.match(err.message, /may still be open/);
    assert.doesNotMatch(err.message, /did not go through|set back to 0/);
    assert.equal(w.state.sent.length, 2, "the approval and the order: no reset");
    assert.equal(lastBridge().status, "signed", "still counted");
    assert.equal(lastBridge().replaced_by, undefined, "the write that was meant to fail did fail");
    record({ id: lastBridge().id, status: "filled", test: "closed" });
  }
});

/** `run` with a ledger that no line can be added to from the moment the receipt of transaction `n` is asked for (`at`: another read). */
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

test("a bridge order that reverted but is not final, with a ledger that cannot be written: still exit 4, and what became of its approval is said", async () => {
  for (const [what, receipts, n, says, open] of [
    ["the reset cannot be recorded, so it is not sent", ["success", "revert", "success"], 2, /could not be set back to 0 \(EACCES.*may still spend up to 1000000000 base units of USDC/s, true],
    ["the reset reverts and that cannot be recorded", ["success", "revert", "revert"], 3, /could not be set back to 0 \(the reset reverted.*may still spend up to 1000000000 base units of USDC/s, true],
    ["the reset lands and that cannot be recorded", ["success", "revert", "success"], 3, /was set back to 0 \(https:\/\/basescan\.org\/tx\/0x/, false],
  ]) {
    const w = world({ receipts, chainOpts: { finalized: 99n } });
    const { prepared } = await B.runBridge(req(), {}, w.deps);
    const err = await withBrokenLedger(w, n, () => prepared.execute().catch((e) => e));
    assert.ok(err instanceof Pending, `${what}: Pending, not ${err?.constructor?.name}: ${err?.message}`);
    assert.match(err.message, /not final yet/, what);
    assert.match(err.message, says, what);
    const doc = jsonOf(["bridge"], err).sato_agent;
    assert.deepEqual([doc.result, doc.exit_code, doc.next.action], ["unknown", 4, open ? "allowance_open" : "check_outcome"], what);
    const row = lastBridge();
    assert.equal(row.status, "signed", `${what}: still counted`);
    assert.equal(w.state.hashes.length, n, `${what}: what was broadcast`);
    assert.equal(row.allowance, n === 2 ? undefined : "reset_signed", `${what}: the write that was meant to fail did fail`);
    assert.equal(row.allowance_error, undefined, what);
    record({ id: row.id, status: "filled", test: "closed" });
  }
});

test("a bridge order that was sent and leaves some allowance, with a ledger that cannot be written: still sent, with a warning that the approval is open", async () => {
  const w = world({ receipts: ["success", { status: "success", spends: usdcUnits(400) }] });
  const { prepared } = await B.runBridge(req(), {}, w.deps);
  const out = await withBrokenLedger(w, 2, () => prepared.execute(), "readContract");
  assert.equal(out.state, "sent");
  assert.equal(out.allowance, "left_open");
  assert.ok(out.warnings.some((l) => /^an approval of USDC to DlnSource is still open: EACCES/.test(l)), JSON.stringify(out.warnings));
  assert.equal(lastBridge().status, "sent");
  assert.equal(lastBridge().allowance, undefined, "the note could not be written");
  record({ id: lastBridge().id, status: "filled", test: "closed" });
});

test("a bridge order that used its approval, on a node that shows it late: read again, no reset; a reset with no outcome seen is checked too", async () => {
  // [what, what the order spends, receipts after it, allowance() by read number, transactions sent and block asked for, answer, transactions]
  for (const [what, spends, more, read, allowance, sent] of [
    ["late node", 1000, [], (i, n, real, block) => { if (i > 3) return real; if (block === undefined) return usdcUnits(1000); throw new Error("block not found"); }, "none_left", 2],
    ["reset not seen, nothing left", 400, ["nonce"], (_i, n, real) => (n === 3 ? 0n : real), "none_left", 3],
    ["reset not seen, still there", 400, ["nonce"], (_i, _n, real) => real, "left_open", 3],
  ]) {
    const w = world({ receipts: ["success", { status: "success", spends: usdcUnits(spends) }, ...more] });
    const { prepared } = await B.runBridge(req(), {}, w.deps);
    const real = w.c.pub.readContract;
    let i = 0;
    w.c.pub.readContract = async (q) => (w.state.sent.length < 2 ? real(q) : read(++i, w.state.sent.length, await real(q), q.blockNumber));
    const out = await prepared.execute();
    assert.deepEqual([out.state, out.allowance, w.state.sent.length], ["sent", allowance, sent], what);
    assert.equal(out.warnings.some((l) => /^nothing is left of the approval of USDC to DlnSource.* on Base may have to wait for it\.$/.test(l)), what === "reset not seen, nothing left", what);
    const row = lastBridge();
    assert.equal(row.status, "sent", what);
    assert.equal(openAllowances([row]).length, what === "late node" ? 0 : 1, what);
    record({ id: row.id, status: "failed", test: "closed" }); // gives its place in the daily limit back to the tests after this one
  }
});

test("a bridge's approval that is itself held says that it may still land and stay open", async () => {
  for (const [step, chainOpts] of [["reject", {}], ["nonce", {}], ["revert", { finalized: 99n }]]) {
    const w = world({ receipts: [step], chainOpts });
    const err = await (await B.runBridge(req(), {}, w.deps)).prepared.execute().catch((e) => e);
    assert.ok(err instanceof Pending, step);
    assert.equal(err.message.split("\n").at(-1), `This was the USDC approval for the bridge, not the order itself, which was not signed. The approval may still land, and would then stay open: deBridge's DlnSource (${DLN_SOURCE}) could spend up to 1000 USDC (token contract ${USDC_BASE}). ${OWNER_CAN}.`, step);
  }
});

test("after an order's nonce is proven taken, the approval reset takes the next one", async () => {
  const other = `0x${"cf".repeat(32)}`;
  record({ kind: "register", status: "sent", chain: "base", tx: other, tx_nonce: 2 });
  const w = world({ receipts: ["success"], chainOpts: { others: { [other]: 2 } } });
  await assert.rejects((await B.runBridge(req(), {}, w.deps)).prepared.execute(), /can never land.*set back to 0/s);
  assert.deepEqual(w.state.hashes.map((h) => h.nonce), [1, 2, 3]);
  assert.deepEqual([lastBridge().status, lastBridge().allowance], ["failed", "reset"]);
  assert.deepEqual([lastBridge().tx_nonce, lastBridge().allowance_tx_nonce], [2, 3], "the reset's nonce is kept beside the order's, not over it");
});

test("a refused or reverted order that turns out to be in a block while proof is looked for: sent, still counted", async () => {
  for (const [step, chainOpts] of [["reject", { landed: true }], ["revert", { finalized: 99n }]]) {
    const w = world({ receipts: ["success", step], chainOpts });
    const before = spentLast24h().usd;
    const real = w.c.pub.getTransactionReceipt;
    let looks = 0;
    w.c.pub.getTransactionReceipt = async (q) => {
      if (step === "reject" && ++looks <= 3) throw Object.assign(new Error("could not be found"), { name: "TransactionReceiptNotFoundError" });
      w.state.allowance = 0n;
      return { ...(await real(q)), status: "success" };
    };
    const out = await (await B.runBridge(req(), {}, w.deps)).prepared.execute();
    assert.deepEqual([out.state, out.tx, out.allowance], ["sent", w.state.hashes[1].hash, "none_left"]);
    assert.equal(lastBridge().status, "sent");
    assert.ok(spentLast24h().usd > before);
    assert.equal(w.state.sent.length, 2);
  }
});

test("a revert whose block is not final yet, of the approval or of the order: held; `reconcile` gives it back once it is final", async () => {
  for (const receipts of [["revert"], ["success", "revert", "success"]]) {
    const w = world({ receipts, chainOpts: { finalized: 99n } });
    const { prepared } = await B.runBridge(req(), {}, w.deps);
    const before = spentLast24h().usd;
    await assert.rejects(prepared.execute(), (e) => e instanceof Pending && /reverted.*not final yet/s.test(e.message));
    assert.ok(spentLast24h().usd > before, "still counted");
    assert.equal(w.state.sent.length, receipts.length);
    const { id } = actions().filter((a) => a.kind === "bridge").at(-1);
    const at = w.c.pub.getBlock;
    w.c.pub.getBlock = async (q) => ({ ...(await at(q)), ...(q.blockTag ? { number: 1000n } : {}) });
    const done = (await reconcile({ evm: () => w.c.pub })).spends.find((s) => s.id === id);
    assert.equal(done.status, "failed", done.reason);
    assert.equal(spentLast24h().usd, before);
  }
});

test("the coin as the amount: value is the fee plus the amount, no approval, and the order id falls back to Sato Hub's hint, labelled", async () => {
  const give = 5n * 10n ** 17n; // 0.5 ETH = $1250
  const w = world({ native: true, give, take: usdcUnits(1240), logOrder: false });
  const { prepared } = await B.runBridge(req({ asset: "ETH", amount: "0.5", receive: "USDC" }), {}, w.deps);
  assert.equal(prepared.display.approval, null);
  const done = await prepared.execute();
  assert.equal(w.state.sent.length, 1);
  assert.equal(w.state.sent[0].value, give + FIX_FEE);
  assert.equal(done.order_id, HINT_ID);
  assert.equal(done.order_id_source, "sato_hub");
  assert.ok(done.warnings.some((x) => /from Sato Hub and is not confirmed by the chain/.test(x)));
});

test("the order id is read from the real CreatedOrder event of a real transaction (the wallet sent MORE than the event's giveAmount)", () => {
  const fx = JSON.parse(readFileSync(new URL("./fixtures/bridge/created-order-receipt.json", import.meta.url), "utf8"));
  const sent = fx.receipt.logs.filter((l) => l.topics[0].startsWith("0xddf252ad") && l.topics[2].endsWith(DLN_SOURCE.slice(2).toLowerCase())).map((l) => BigInt(l.data))[0];
  assert.equal(sent, 3_315_908n, "what left the wallet: the event's giveAmount 3,313,256 plus its percentFee 2,652");
  const plan = {
    giveAmount: sent,
    takeAmount: 3_000_016n,
    taker: MAKER,
    chain: "base",
    chainOut: "arbitrum",
    recipient: getAddress("0xa5a634557e1a93e9f7be26c55010f01337b08184"),
    tokenIn: { address: USDC_BASE },
    tokenOut: { address: USDC_ARB },
  };
  const got = B.readCreatedOrder(fx.receipt, plan);
  assert.equal(got.order_id, ORDER_ID);
  // another amount (including the event's own net figure), maker, recipient, token or chain is not this order
  assert.equal(B.readCreatedOrder(fx.receipt, { ...plan, giveAmount: 3_313_256n }), null, "the net figure is not what left the wallet");
  assert.equal(B.readCreatedOrder(fx.receipt, { ...plan, giveAmount: sent + 1n }), null);
  assert.equal(B.readCreatedOrder(fx.receipt, { ...plan, takeAmount: 3_000_017n }), null);
  assert.equal(B.readCreatedOrder(fx.receipt, { ...plan, taker: getAddress("0x20FE51A9229EEf2cF8Ad9E89d91CAb9312cF3b7A") }), null);
  assert.equal(B.readCreatedOrder(fx.receipt, { ...plan, recipient: MAKER }), null, "paying another address");
  assert.equal(B.readCreatedOrder(fx.receipt, { ...plan, chainOut: "polygon" }), null);
  const moved = { ...fx.receipt, logs: fx.receipt.logs.map((l) => ({ ...l, address: "0x4f01251b0a11ca9bcc01ac3726ee779cff9298f5" })) };
  assert.equal(B.readCreatedOrder(moved, plan), null, "an event from another contract");
  // two matching events are not one order
  const twice = { ...fx.receipt, logs: [...fx.receipt.logs, ...fx.receipt.logs.filter((l) => l.address === DLN_SOURCE.toLowerCase())] };
  assert.equal(B.readCreatedOrder(twice, plan), null);
});

/** A bridge of 10 USDC with a fixed fee of $0.03, so that these runs together stay under the test owner's daily limit. */
const SMALL = req({ amount: "10" });
const small = (o = {}) => world({ give: usdcUnits(10), take: usdcUnits(9.97), oraclePrice: ethPrice(25), ...o });

/** One flagged bridge: it asks once, the code then covers it, `auto` never asks, and the ledger keeps the warning. */
async function asksOnce(mk, codes) {
  const w = mk();
  const err = await B.runBridge(SMALL, {}, w.deps).catch((e) => e);
  assert.ok(err instanceof NeedsApproval, String(err?.stack ?? err));
  assert.deepEqual(err.intent.confirm_reasons, codes);
  assert.equal(w.state.sent.length, 0);
  assert.equal((await (await B.runBridge(SMALL, { approve: err.approval.code }, mk().deps)).prepared.execute()).state, "sent");
  setup({ tradeWarnings: "auto" });
  try {
    const { prepared, confirm } = await B.runBridge(SMALL, {}, mk().deps);
    assert.deepEqual(confirm, []);
    assert.equal((await prepared.execute()).state, "sent");
  } finally {
    setup({ tradeWarnings: "ask" });
  }
  return err;
}

test("an answer that is not signed, or whose signature does not check out, asks once and goes ahead on auto", async () => {
  const unsigned = () => small({ hubReply: (r) => ({ structured: { ...r, meta: {} } }) });
  const err = await asksOnce(unsigned, ["signature_unverified"]);
  assert.match(err.message, /it carries no signature/);
  await asksOnce(() => small({ verifySignature: async () => { throw new Error("bad_signature"); } }), ["signature_unverified"]);
});

test("a bridge answer signed with a revoked key is refused, also with warnings on auto", async () => {
  const revoked = { verifySignature: async () => { throw Object.assign(new Error("revoked"), { code: "key_revoked" }); } };
  try {
    for (const tradeWarnings of ["ask", "auto"]) {
      setup({ tradeWarnings });
      const w = small(revoked);
      const err = await B.runBridge(SMALL, {}, w.deps).then(() => null, (e) => e);
      assert.deepEqual(err?.refusals?.map((r) => r.rule), ["signing_key_revoked"], tradeWarnings);
      assert.equal(w.state.sent.length, 0, tradeWarnings);
      assert.match(err.message, /Nothing was signed\. Please update Sato Agent to the latest version, then send this same bridge again/);
    }
  } finally {
    setup({ tradeWarnings: "ask" });
  }
});

test("a bridge fee above the rate, or to another address, asks once; the approval binds the figure and the address", async () => {
  const high = await asksOnce(() => small({ take: usdcUnits(9.85), factsExtra: { feeBps: 90 } }), ["fee_above_tier_at_90bps", "fee_not_as_disclosed_at_90bps"]);
  assert.equal(high.intent.fee_max_bps, 90, "the approval states the fee it covers");
  assert.deepEqual(high.reason_codes, ["fee_above_tier", "fee_not_as_disclosed"], "the public names only");
  assert.match(high.fee_line, /^Sato Hub fee: 0\.90% \(90 bps/);
  const e = await B.runBridge(SMALL, {}, small({ take: usdcUnits(9.85), factsExtra: { feeBps: 90 } }).deps).catch((x) => x);
  const worse = await B.runBridge(SMALL, { approve: e.approval.code }, small({ take: usdcUnits(9), factsExtra: { feeBps: 900 } }).deps).catch((x) => x);
  assert.ok(worse instanceof NeedsApproval, "a yes to 0.9% is not a yes to 9%");
  assert.ok(worse.intent.confirm_reasons.includes("fee_above_tier_at_900bps"));

  const A1 = "0x1111111111111111111111111111111111111111";
  const A2 = "0x2222222222222222222222222222222222222222";
  const to = (feeRecipient) => () => small({ factsExtra: { feeRecipient } });
  await asksOnce(to(A1), [`fee_recipient_changed_${A1}`]);
  const a = await B.runBridge(SMALL, {}, to(A1)().deps).catch((x) => x);
  const b = await B.runBridge(SMALL, { approve: a.approval.code }, to(A2)().deps).catch((x) => x);
  assert.deepEqual(b.intent?.confirm_reasons, [`fee_recipient_changed_${A2}`], "a yes to one address does not cover another");
  const { prepared } = await B.runBridge(SMALL, { dryRun: true }, to(A1)().deps);
  assert.equal(prepared.display.sato_fee.recipient, A1);
  assert.match(B.bridgeLines(prepared.display).join("\n"), new RegExp(`Fee: 0\\.25%.*${A1} receives it once the order is filled`));
});

test("a bridge with no fee, a lower one or a waived one goes ahead without a question, and the lines say so", async () => {
  for (const [o, code] of [
    [{ factsExtra: { feeBps: 0, feeAmount: 0n } }, "fee_missing"],
    [{ factsExtra: { feeBps: 10 } }, "fee_below_tier"],
    [{ factsExtra: { feeBps: 0, feeAmount: 0n }, responseExtra: { sato_fee_bps: 0, sato_fee_tier: null, sato_fee_waived: { reason: "promotion", detail: null } } }, "fee_waived"],
    [{ factsExtra: { feeBps: 10 }, responseExtra: { sato_fee_bps: 10, sato_fee_reduced: { reason: "venue_cap", detail: null, tier_bps: 25 } } }, "fee_reduced"],
  ]) {
    const { prepared, confirm } = await B.runBridge(SMALL, {}, small(o).deps);
    assert.deepEqual([confirm, prepared.display.warnings.map((x) => [x.code, x.severity])], [[], [[code, "info"]]], code);
    const none = o.factsExtra.feeBps === 0;
    assert.equal(prepared.display.sato_fee.recipient === null, none);
    if (none) assert.match(B.bridgeLines(prepared.display).join("\n"), /Sato Hub fee: none on this bridge\./);
    assert.equal((await prepared.execute()).state, "sent");
  }
});

test("a bridge answer with no transaction is one plain refusal with Sato Hub's reason, before the signature is looked at", async () => {
  const answer = (body) => small({ hubReply: () => ({ structured: { mode: "build-tx", venue: "none", ...body } }), verifySignature: async () => { throw new Error("must not be reached"); } });
  for (const [body, rule, message] of [
    [{ tx: null, unavailable: "deBridge has no route" }, "no_transaction", "Sato Hub had no transaction for this bridge: deBridge has no route."],
    [{ tx: null, warnings: [{ code: "x", message: "The amount is too small." }] }, "no_transaction", "Sato Hub had no transaction for this bridge: The amount is too small."],
    [{ tx: null, withheld: { rule: "E1", reason: "the recipient is blocked" } }, "tx_withheld", "Sato Hub had no transaction for this bridge: the recipient is blocked."],
  ]) {
    const w = answer(body);
    const err = await B.runBridge(SMALL, {}, w.deps).catch((e) => e);
    assert.deepEqual(err.refusals.map((r) => [r.rule, r.message]), [[rule, message]]);
    assert.equal(w.seen.verify.length, 0);
  }
});

test("Sato Hub's own simulation is not required for a bridge: its note is shown as info and the kit's simulation decides", async () => {
  const warnings = [{ code: "simulation_not_run", severity: "caution", message: "Sato Hub did not simulate this bridge." }];
  for (const simulation of [undefined, null, { ok: null }, { ok: false }]) {
    const w = small({ responseExtra: { simulation, warnings } });
    const { prepared, confirm } = await B.runBridge(SMALL, {}, w.deps);
    assert.deepEqual(confirm, []);
    assert.deepEqual(prepared.display.warnings.map((x) => [x.code, x.severity]), [["simulation_not_run", "info"]]);
    assert.equal(w.seen.sim.length, 1, "the kit simulated it itself");
  }
});

test("Sato Hub's answer is held to its age and to the order check: nothing is signed otherwise", async () => {
  // signed three minutes ago
  const old = world({ signedAt: Date.now() - 180_000 });
  assert.deepEqual(await rulesOf(B.runBridge(req(), {}, old.deps)), ["signature_stale"]);
  // an error from Sato Hub is said plainly
  const down = world({ hubReply: () => ({ isError: true, text: "deBridge declined to quote this address (its compliance check flagged it)" }) });
  const err = await B.runBridge(req(), {}, down.deps).catch((e) => e);
  assert.equal(err.refusals[0].rule, "bridge_quote_unavailable");
  assert.match(err.refusals[0].message, /compliance check flagged it/);
  // the order check says no
  const rule = (r) => new Refused([{ rule: r, limit: null, observed: null, message: "x; nothing was signed" }]);
  const wrong = world({ verifyThrows: rule("bridge_recipient_not_own") });
  assert.deepEqual(await rulesOf(B.runBridge(req(), {}, wrong.deps)), ["bridge_recipient_not_own"]);
  assert.equal(wrong.state.sent.length, 0);
});

test("Sato Hub's launch pause (P0) is shown as sato_paused with the server's reason on a bridge; nothing is verified or signed", async () => {
  const pausedBody = { mode: "build-tx", venue: "none", tx: null, sato_fee_bps: null, withheld: { rule: "P0", reason: "Sato Hub has paused bridges for the launch" } };
  const w = world({ hubReply: () => ({ structured: pausedBody, isError: false }), verifySignature: async () => { throw new Error("must not be reached"); } });
  const err = await B.runBridge(req(), {}, w.deps).then(() => null, (e) => e);
  assert.deepEqual(err.refusals.map((r) => r.rule), ["sato_paused"]);
  assert.match(err.refusals[0].message, /Sato Hub says: Sato Hub has paused bridges for the launch\. Nothing was built or signed\./);
  assert.equal(w.state.sent.length, 0);
  assert.equal(w.seen.verify.length, 0);
});

test("the kit looks at what the order check returned too: a wrong contract, value, amount or spender, or a fee it cannot read, is refused", async () => {
  const cases = [
    [{ txTo: "0x663DC15D3C1aC63ff12E45Ab68FeA3F0a883C251" }, "bridge_wrong_contract"],
    [{ factsExtra: { value: FIX_FEE * 2n } }, "bridge_value_mismatch"],
    [{ factsExtra: { giveAmount: usdcUnits(999) } }, "bridge_give_mismatch"],
    [{ factsExtra: { approvalSpender: "0x663DC15D3C1aC63ff12E45Ab68FeA3F0a883C251" } }, "bridge_spender_mismatch"],
    [{ factsExtra: { feeBps: null } }, "verifier_answer_unreadable"],
    [{ factsExtra: { feeBps: 12.5 } }, "verifier_answer_unreadable"],
    [{ factsExtra: { takeAmount: 0n } }, "bridge_take_mismatch"],
  ];
  for (const [o, rule] of cases) {
    const w = world(o);
    const r = await rulesOf(B.runBridge(req(), {}, w.deps));
    assert.ok(r.includes(rule), `${rule}: got ${r}`);
    assert.equal(w.state.sent.length, 0);
  }
});

test("the protocol's fixed fee is read onchain: unreadable or above the ceiling is refused", async () => {
  assert.deepEqual(await rulesOf(B.runBridge(req(), {}, world({ readFee: () => { throw new Error("rpc down"); } }).deps)), ["fix_fee_unreadable"]);
  assert.deepEqual(await rulesOf(B.runBridge(req(), {}, world({ readFee: () => 10n ** 17n }).deps)), ["fix_fee_over_ceiling"]);
});

test("the kit's own simulation: it must run, must pass, and nothing but the amount and the fee may leave", async () => {
  const sim = (fn) => world({ simulate: fn });
  const ok = (logs) => (calls) => [{ calls: calls.map((c) => (c.data.startsWith("0x095ea7b3") ? { status: "0x1", gasUsed: "0x1", logs: [] } : { status: "0x1", gasUsed: "0x2", logs })) }];
  const give = usdcUnits(1000);
  const good = [transferLog(NATIVE_PLACEHOLDER, MAKER, DLN_SOURCE, FIX_FEE), transferLog(USDC_BASE, MAKER, DLN_SOURCE, give)];
  assert.deepEqual(await rulesOf(B.runBridge(req(), {}, sim(ok(good)).deps)), []);
  assert.deepEqual(await rulesOf(B.runBridge(req(), {}, sim(() => { throw new Error("method not found"); }).deps)), ["simulation_unavailable"]);
  assert.deepEqual(await rulesOf(B.runBridge(req(), {}, sim(() => { throw Object.assign(new Error("x"), { details: "insufficient funds for gas" }); }).deps)), ["not_enough_eth"]);
  assert.deepEqual(await rulesOf(B.runBridge(req(), {}, sim(() => [{ calls: [{ status: "0x1", logs: [] }] }]).deps)), ["simulation_unavailable"], "an answer it cannot read");
  assert.deepEqual(await rulesOf(B.runBridge(req(), {}, sim((calls) => [{ calls: calls.map(() => ({ status: "0x0", returnData: "0x", logs: [] })) }]).deps)), ["simulation_failed"]);
  const more = [transferLog(NATIVE_PLACEHOLDER, MAKER, DLN_SOURCE, FIX_FEE), transferLog(USDC_BASE, MAKER, DLN_SOURCE, give + 1n)];
  assert.deepEqual(await rulesOf(B.runBridge(req(), {}, sim(ok(more)).deps)), ["bridge_outflow_mismatch"]);
  const dai = [...good, transferLog("0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb", MAKER, DLN_SOURCE, 5n)];
  assert.deepEqual(await rulesOf(B.runBridge(req(), {}, sim(ok(dai)).deps)), ["other_token_leaves"]);
  const moreEth = [transferLog(NATIVE_PLACEHOLDER, MAKER, DLN_SOURCE, FIX_FEE * 2n), transferLog(USDC_BASE, MAKER, DLN_SOURCE, give)];
  assert.deepEqual(await rulesOf(B.runBridge(req(), {}, sim(ok(moreEth)).deps)), ["outflow_exceeds_amount"]);
  // what comes back to the wallet is not a leak
  const back = [...good, transferLog(USDC_BASE, DLN_SOURCE, MAKER, 1n)];
  assert.deepEqual(await rulesOf(B.runBridge(req(), {}, sim(ok(back)).deps)), ["bridge_outflow_mismatch"], "a net outflow other than the amount is not accepted either way");
});

test("a dry run reserves nothing, signs nothing and asks nobody, even in ask mode", async () => {
  setup({ approval: "ask" });
  const approvalsBefore = entries().filter((e) => e.kind === "approval").length;
  const countBefore = entries().filter((e) => e.kind === "bridge").length;
  const w = world();
  const { prepared } = await B.runBridge(req(), { dryRun: true }, w.deps);
  assert.ok(prepared.display.arrives);
  assert.equal(w.state.sent.length, 0);
  assert.equal(entries().filter((e) => e.kind === "bridge").length, countBefore);
  assert.equal(entries().filter((e) => e.kind === "approval").length, approvalsBefore);
  setup({ approval: "auto" });
});

test("the plan goes stale after two minutes, before and after the approval", async () => {
  const w = world({ signedAt: 1_000_000 });
  const { prepared } = await B.runBridge(req(), {}, { ...w.deps, now: 1_000_000, clock: () => 1_000_000 + 130_000 });
  await assert.rejects(prepared.execute(), (e) => e instanceof Refused && e.refusals[0].rule === "plan_stale");
  assert.equal(w.state.sent.length, 0, "nothing was reserved or signed");
  // after the approval: the clock moves between the two signings
  const w2 = world({ signedAt: 5_000_000 });
  let t = 5_000_000;
  const { prepared: p2 } = await B.runBridge(req(), {}, { ...w2.deps, now: t, clock: () => ((t += 100_000), t) });
  const err = await p2.execute().catch((e) => e);
  assert.ok(err instanceof Refused);
  assert.equal(err.refusals[0].rule, "plan_expired");
  assert.equal(w2.state.sent.length, 2, "approve, then approve(0)");
  assert.equal(BigInt(`0x${w2.state.sent[1].data.slice(-64)}`), 0n);
  // --json: the approval was signed, so it never says otherwise, and the next step only looks.
  const doc = jsonOf(["bridge"], err);
  assert.doesNotMatch(JSON.stringify(doc), NOTHING_HAPPENED);
  assert.match(doc.sato_agent.error.message, /already signed the USDC approval.*The bridge order was not signed\..*set back to 0/s);
  assert.deepEqual([doc.sato_agent.next.action, doc.sato_agent.next.args], ["check_outcome", ["bridge", "status", "--json"]]);
  // The reset failed: the owner is told what may still be spent.
  const w3 = world({ signedAt: 5_000_000, receipts: ["success", { status: "revert", logs: [] }] });
  let t3 = 5_000_000;
  const { prepared: p3 } = await B.runBridge(req(), {}, { ...w3.deps, now: t3, clock: () => ((t3 += 100_000), t3) });
  const open = jsonOf(["bridge"], await p3.execute().catch((e) => e));
  assert.match(open.sato_agent.error.message, /may still spend up to \d+ base units of USDC/);
  assert.deepEqual([open.sato_agent.next.by, open.sato_agent.next.action], ["owner", "allowance_open"]);
});

test("which asset arrives: the destination's first stablecoin; the same coin for a coin; a different coin must be named", async () => {
  const w = world();
  const d = async (r, o = {}) => (await B.sizeBridge(r, { ...w.deps, ...o }));
  assert.equal((await d(req({ toChain: "bnb" }))).tokenOut.symbol, "USDT", "BNB Chain's first stablecoin is USDT");
  assert.equal((await d(req({ toChain: "solana" }))).tokenOut.symbol, "USDC");
  assert.equal((await d(req({ asset: "ETH", amount: "0.1" }))).tokenOut.symbol, "ETH", "ETH to ETH");
  await assert.rejects(d(req({ asset: "ETH", amount: "0.1", toChain: "polygon" })), (e) => e instanceof B.BridgeUsage && /--receive is needed/.test(e.message));
  assert.equal((await d(req({ asset: "ETH", amount: "0.1", toChain: "polygon", receive: "POL" }))).tokenOut.native, true);
  await assert.rejects(d(req({ asset: "PEPE" })), (e) => e instanceof B.BridgeUsage && /is none of those/.test(e.message));
  await assert.rejects(d(req({ receive: "WETH" })), B.BridgeUsage);
  await assert.rejects(d(req({ toChain: "base" })), /same chain/);
  await assert.rejects(d(req({ amount: "1.0000001" })), /not a USDC amount/);
  // all: the whole stablecoin balance; refused for a coin
  const all = await d(req({ amount: "all" }), { tokenBalance: async () => usdcUnits(42.5) });
  assert.equal(all.amountText, "42.5");
  assert.equal(all.amountIsAll, true);
  await assert.rejects(d(req({ asset: "ETH", amount: "all" })), /give an amount/);
});

test("Arbitrum as the source asks the node for the gas of the approval and the order", async () => {
  const w = world({ chain: "arbitrum", chainOut: "base" });
  const { prepared } = await B.runBridge(req({ chain: "arbitrum", toChain: "base" }), {}, w.deps);
  await prepared.execute();
  assert.equal(w.c.chainKey, "arbitrum");
  assert.equal(w.state.estimated.length, 2, "approval and order each get the node's estimate");
});

test("status: deBridge's words, the ledger follows, and a service that is down is said, not guessed", async () => {
  const mk = (id, extra) => {
    record({ id, kind: "bridge", status: "submitted", chain: "base", chain_out: "arbitrum", usd: 10, asset_in: "USDC", amount_in: "10", asset_out: "USDC", take_amount: "9.5", to: DLN_SOURCE });
    record({ id, status: "sent", tx: `0x${id.replace(/-/g, "").padEnd(64, "a").slice(0, 64)}`, order_id_source: "log", ...extra });
  };
  const oid = (n) => `0x${String(n).repeat(64)}`;
  mk("s-waiting", { order_id: oid(1) });
  mk("s-filled", { order_id: oid(2) });
  mk("s-cancelled", { order_id: oid(3) });
  mk("s-unknown", { order_id: oid(4) });
  mk("s-odd", { order_id: oid(5) });
  const statuses = { [oid(1)]: "Created", [oid(2)]: "ClaimedUnlock", [oid(3)]: "OrderCancelled", [oid(5)]: "Mystery" };
  const asked = [];
  const fetch = async (url, init) => {
    asked.push({ url, init });
    const id = url.match(/order\/(0x[0-9a-f]{64})\/status/)?.[1];
    if (statuses[id]) return { status: 200, json: async () => ({ status: statuses[id], orderId: id }) };
    return { status: 400, json: async () => ({ errorCode: 15, errorId: "UNKNOWN_ORDER", errorMessage: "Order not found." }) };
  };
  const view = async (id) => (await B.bridgeStatus({ id }, { fetch })).bridges[0];
  assert.equal((await view("s-waiting")).plain, "waiting for a solver to fill it");
  const filled = await view("s-filled");
  assert.equal(filled.plain, "arrived on Arbitrum");
  assert.equal(actions().find((a) => a.id === "s-filled").status, "filled");
  assert.equal((await view("s-cancelled")).plain, "cancelled; the refund on Base is on its way");
  assert.equal(actions().find((a) => a.id === "s-cancelled").status, "cancelled");
  assert.equal(actions().find((a) => a.id === "s-cancelled").usd, 10, "a cancelled order stays counted");
  assert.match((await view("s-unknown")).plain, /has not listed this order yet/);
  assert.equal(actions().find((a) => a.id === "s-unknown").status, "sent", "an unlisted order is not touched");
  assert.match((await view("s-odd")).plain, /reports "Mystery", which this kit does not know/);
  assert.equal(actions().find((a) => a.id === "s-odd").status, "sent");
  // every call named the kit, with a timeout signal
  assert.ok(asked.every((a) => /^sato-agent\//.test(a.init.headers["user-agent"]) && a.init.signal));
  // a terminal row is not asked again
  const n = asked.length;
  await view("s-filled");
  assert.equal(asked.length, n);
  // the service is down
  mk("s-down", { order_id: oid(6) });
  const down = await B.bridgeStatus({ id: "s-down" }, { fetch: async () => { throw new Error("connect ECONNREFUSED"); } });
  assert.equal(down.bridges[0].state, "unavailable");
  assert.match(down.bridges[0].plain, /status service did not answer/);
  assert.equal(actions().find((a) => a.id === "s-down").status, "sent");
  assert.match(down.note, /not lost/);
  const http500 = await B.bridgeStatus({ id: "s-down" }, { fetch: async () => ({ status: 503, json: async () => ({}) }) });
  assert.equal(http500.bridges[0].state, "unavailable");
  // a listing: everything in flight, newest last, with lines
  const all = await B.bridgeStatus({}, { fetch });
  assert.ok(all.bridges.length >= 5);
  assert.match(B.bridgeStatusLines(all).join("\n"), /Base -> Arbitrum {2}10 USDC -> 9\.5 USDC: /);
  await assert.rejects(B.bridgeStatus({ id: "nonexistent" }, { fetch }), /no bridge in this wallet's ledger matches/);
});

test("status: a signed order with no id is looked up from its transaction; an order id of someone else's is only read", async () => {
  record({ id: "s-pend", kind: "bridge", status: "submitted", chain: "polygon", chain_out: "base", usd: 5, asset_in: "USDC", amount_in: "5", asset_out: "USDC", take_amount: "4", to: DLN_SOURCE });
  record({ id: "s-pend", status: "signed", step: "order", tx: `0x${"b".repeat(64)}` });
  record({ id: "s-pend", status: "pending", step: "order" });
  const idNew = `0x${"c".repeat(64)}`;
  const fetch = async (url) => {
    if (url.includes("/tx/")) return { status: 200, json: async () => ({ orderIds: [idNew] }) };
    if (url.includes(idNew)) return { status: 200, json: async () => ({ status: "Fulfilled", orderId: idNew }) };
    return { status: 400, json: async () => ({ errorId: "UNKNOWN_ORDER" }) };
  };
  const r = await B.bridgeStatus({ id: "s-pend" }, { fetch });
  assert.equal(r.bridges[0].plain, "arrived on Base");
  const row = actions().find((a) => a.id === "s-pend");
  assert.equal(row.status, "filled");
  assert.equal(row.order_id, idNew);
  assert.equal(row.order_id_source, "debridge_api");
  // an unknown tx: said, with "do not retry"
  record({ id: "s-lost", kind: "bridge", status: "submitted", chain: "base", chain_out: "arbitrum", usd: 5, to: DLN_SOURCE });
  record({ id: "s-lost", status: "signed", tx: `0x${"d".repeat(64)}` });
  const lost = await B.bridgeStatus({ id: "s-lost" }, { fetch: async () => ({ status: 200, json: async () => ({ orderIds: [] }) }) });
  assert.match(lost.bridges[0].plain, /does not list an order for this transaction yet.*Do NOT retry/);
  // an order id not in the ledger
  const other = `0x${"e".repeat(64)}`;
  const foreign = await B.bridgeStatus({ id: other }, { fetch: async () => ({ status: 200, json: async () => ({ status: "Fulfilled", orderId: other }) }) });
  assert.equal(foreign.bridges[0].foreign, true);
  assert.match(foreign.note, /nothing was written/);
});

test("the lines never call a sent order bridged, and carry the sentence about Sato Hub's fee", async () => {
  const w = world();
  const { prepared } = await B.runBridge(req(), { dryRun: true }, w.deps);
  const text = B.bridgeLines(prepared.display).join("\n");
  assert.match(text, /Sato Hub fee: 0\.25% \(25 bps, cross-chain\), taken from the amount sent; Sato Hub receives it once the order is filled, not before\./);
  assert.match(text, /Recipient: this bot's own address on Arbitrum/);
  assert.match(text, /Arrives on Arbitrum: exactly 997\.5 USDC/);
  assert.match(text, /Bridge Base -> Arbitrum via deBridge/);
  assert.match(text, /fixed fee of 0\.001 ETH/);
  assert.doesNotMatch(text, /\b(bridged|safe|secure|trusted|verified|guaranteed|profit)\b/i);
});

// ---------------------------------------------------------------- the adversarial review's findings

test("a quote that pays out more than the amount SENT needs the owner's yes (stablecoins: any amount above; 2% with a priced coin); the fixed fee is never counted as paying the solver", async () => {
  // 1000 USDC sent (+ $2.50 fixed fee to deBridge); arrives 1100: above what was sent
  const w = world({ take: usdcUnits(1100) });
  const err = await B.runBridge(req(), {}, w.deps).catch((e) => e);
  assert.ok(err instanceof NeedsApproval);
  assert.deepEqual(err.intent.confirm_reasons, ["bridge_take_above_market"]);
  assert.match(err.reasons[0], /pays out more than it sends.*it may never be filled/);
  const dry = await B.runBridge(req(), { dryRun: true }, world({ take: usdcUnits(1100) }).deps);
  assert.match(B.bridgeLines(dry.prepared.display).join("\n"), /Total cost: none by the kit's prices; the order pays out more than it costs/);
  // the review's case: 1002 arriving for 1000 sent is under the spend (1002.50) but above the amount sent: no solver is paid to fill it
  const review = await B.runBridge(req(), { dryRun: true }, world({ take: usdcUnits(1002) }).deps);
  assert.deepEqual(review.prepared.confirm.map((r) => r.code), ["bridge_take_above_market"]);
  // just above the amount sent, between stablecoins, already asks
  const over = await B.runBridge(req(), { dryRun: true }, world({ take: usdcUnits(1000.5) }).deps);
  assert.deepEqual(over.prepared.confirm.map((r) => r.code), ["bridge_take_above_market"]);
  // exactly the amount sent arriving is unfillable too (the solver is paid from the amount sent less the fees): it asks
  const even = await B.runBridge(req(), { dryRun: true }, world({ take: usdcUnits(1000) }).deps);
  assert.deepEqual(even.prepared.confirm.map((r) => r.code), ["bridge_take_above_market"]);
  // an honest order pays out less than the amount sent less Sato Hub's 0.25%: no reason
  const near = await B.runBridge(req(), { dryRun: true }, world({ take: usdcUnits(997) }).deps);
  assert.equal(near.prepared.confirm.length, 0);
  // a priced coin out: 2% wide against the $1000 sent. $1025 of ETH is 2.5% above; $1015 is 1.5%
  const eth = (usd) => world({ tokenOut: ZERO, take: BigInt(Math.round((usd / 2500) * 1e18)) });
  const wide = await B.runBridge(req({ receive: "ETH" }), { dryRun: true }, eth(1025).deps);
  assert.deepEqual(wide.prepared.confirm.map((r) => r.code), ["bridge_take_above_market"]);
  const ok = await B.runBridge(req({ receive: "ETH" }), { dryRun: true }, eth(1015).deps);
  assert.equal(ok.prepared.confirm.length, 0);
});

test("the solver named to fill the order: empty or a deBridge solver seen live passes; any other needs the owner's yes; the ledger and the lines say who", async () => {
  const unknown = "0x000000000000000000000000000000000000dead";
  const w = world({ factsExtra: { allowedTakerDst: unknown } });
  const err = await B.runBridge(req(), {}, w.deps).catch((e) => e);
  assert.ok(err instanceof NeedsApproval);
  assert.deepEqual(err.intent.confirm_reasons, ["bridge_unknown_taker"]);
  assert.match(err.reasons[0], /0x000000…dead as the only solver allowed to fill it/);
  // approved, it runs and the ledger keeps the taker
  const ok = await B.runBridge(req(), { approve: err.approval.code }, world({ factsExtra: { allowedTakerDst: unknown } }).deps);
  await ok.prepared.execute();
  assert.equal(actions().filter((a) => a.kind === "bridge").at(-1).allowed_taker_dst, unknown);
  // a Solana solver (32 bytes) seen live, and an empty field (anyone), pass quietly
  const sol = "0x1bdded375f57c27748f09ce52b7a6e2dc46f6c04d61da47e55747e4fed7e7931";
  for (const taker of [sol, "0x", KNOWN_TAKER.toUpperCase().replace("0X", "0x")]) {
    const r = await B.runBridge(req(), { dryRun: true }, world({ factsExtra: { allowedTakerDst: taker } }).deps);
    assert.equal(r.prepared.confirm.length, 0, taker);
  }
  const known = await B.runBridge(req(), { dryRun: true }, world().deps);
  assert.deepEqual(known.prepared.display.filled_by, { allowed_taker_dst: KNOWN_TAKER, short: "0x555ce2…c35b", known: true });
  assert.match(B.bridgeLines(known.prepared.display).join("\n"), /Filled by: 0x555ce2…c35b \(a deBridge solver this kit has seen\)/);
});

test("the transaction must carry the source chain's id, as a swap's does: a missing or wrong one is refused", async () => {
  const strip = (v) => (r) => ({ structured: { ...r, tx: { ...r.tx, chain_id: v } } });
  for (const v of [undefined, null, 1]) {
    const w = world({ hubReply: strip(v) });
    assert.ok((await rulesOf(B.runBridge(req(), {}, w.deps))).includes("response_mismatch"), String(v));
    assert.equal(w.state.sent.length, 0);
  }
});

test("the coin as the amount: the simulation must show the amount AND the fixed fee leaving, not less", async () => {
  const give = 5n * 10n ** 17n;
  const short = (calls) => [{ calls: calls.map(() => ({ status: "0x1", gasUsed: "0x1", logs: [transferLog(NATIVE_PLACEHOLDER, MAKER, DLN_SOURCE, FIX_FEE)] })) }];
  const w = world({ native: true, give, take: usdcUnits(1240), simulate: short });
  assert.deepEqual(await rulesOf(B.runBridge(req({ asset: "ETH", amount: "0.5", receive: "USDC" }), {}, w.deps)), ["bridge_outflow_mismatch"]);
});

test("status: an id that is only Sato Hub's word is checked against deBridge's list for the transaction before the order is ever marked filled", async () => {
  const oid = (c) => `0x${c.repeat(64)}`;
  const seed = (id, hub, extra = {}) => {
    record({ id, kind: "bridge", status: "submitted", chain: "base", chain_out: "arbitrum", usd: 10, asset_in: "USDC", amount_in: "10", asset_out: "USDC", take_amount: "9.5", to: DLN_SOURCE });
    record({ id, status: "sent", tx: `0x${id.replace(/-/g, "").padEnd(64, "9").slice(0, 64)}`, order_id: hub, order_id_source: "sato_hub", ...extra });
  };
  const asked = [];
  const world2 = (ids, statusOf = () => "Fulfilled") => async (url) => {
    asked.push(url);
    if (url.includes("/tx/")) return ids === null ? { status: 503, json: async () => ({}) } : { status: 200, json: async () => ({ orderIds: ids }) };
    const id = url.match(/order\/(0x[0-9a-f]{64})\/status/)[1];
    return { status: 200, json: async () => ({ status: statusOf(id), orderId: id }) };
  };
  // deBridge lists another id: that one is used, the difference is said, and the hub's (a filled order that is not ours) is never asked
  seed("h-other", oid("1"));
  const r1 = await B.bridgeStatus({ id: "h-other" }, { fetch: world2([oid("2")], (id) => (id === oid("2") ? "Created" : "Fulfilled")) });
  assert.equal(r1.bridges[0].order_id, oid("2"));
  assert.equal(r1.bridges[0].plain, "waiting for a solver to fill it");
  assert.match(r1.bridges[0].plain_note, /not the 0x1+ Sato Hub named/);
  assert.ok(!asked.some((u) => u.includes(oid("1"))), "the hub's id is never asked for its status");
  const row1 = actions().find((a) => a.id === "h-other");
  assert.equal(row1.order_id, oid("2"));
  assert.equal(row1.order_id_source, "debridge_api");
  assert.equal(row1.status, "sent");
  // deBridge lists the hub's id: confirmed, then filled is allowed
  seed("h-same", oid("3"));
  const r2 = await B.bridgeStatus({ id: "h-same" }, { fetch: world2([oid("3")]) });
  assert.equal(r2.bridges[0].plain, "arrived on Arbitrum");
  assert.equal(actions().find((a) => a.id === "h-same").status, "filled");
  // deBridge lists nothing yet: no status call on the hub's id, nothing marked
  seed("h-none", oid("4"));
  const before = asked.length;
  const r3 = await B.bridgeStatus({ id: "h-none" }, { fetch: world2([]) });
  assert.equal(r3.bridges[0].state, "unconfirmed");
  assert.match(r3.bridges[0].plain, /order id cannot be confirmed/);
  assert.equal(asked.length - before, 1, "only the list for the transaction");
  assert.equal(actions().find((a) => a.id === "h-none").status, "sent");
  // deBridge down: said, nothing marked
  seed("h-down", oid("5"));
  const r4 = await B.bridgeStatus({ id: "h-down" }, { fetch: world2(null) });
  assert.equal(r4.bridges[0].state, "unavailable");
  assert.equal(actions().find((a) => a.id === "h-down").status, "sent");
});

test("status: an order still Created after 30 minutes says it is not filled and how it can be cancelled (no cancel command)", async () => {
  const id = "stuck-1";
  record({ id, kind: "bridge", status: "submitted", chain: "base", chain_out: "arbitrum", usd: 10, asset_in: "USDC", amount_in: "10", asset_out: "USDC", take_amount: "9.5", to: DLN_SOURCE });
  record({ id, status: "sent", sent_at: new Date(Date.now() - 45 * 60_000).toISOString(), tx: `0x${"7".repeat(64)}`, order_id: `0x${"8".repeat(64)}`, order_id_source: "log" });
  const fetch = async () => ({ status: 200, json: async () => ({ status: "Created" }) });
  const stuck = (await B.bridgeStatus({ id }, { fetch })).bridges[0];
  assert.equal(stuck.stuck, true);
  assert.match(stuck.plain, /not filled after 4\d minutes/);
  assert.match(stuck.plain, /own address on Arbitrum is the order's authority/);
  assert.match(stuck.plain, /app\.debridge\.finance/);
  assert.match(stuck.plain, /refund on Base/);
  assert.match(stuck.plain, /gas on Arbitrum/);
  assert.match(stuck.plain, /no cancel command/);
  // a fresh one is just waiting
  const young = (await B.bridgeStatus({ id }, { fetch, now: Date.now() - 44 * 60_000 })).bridges[0];
  assert.equal(young.plain, "waiting for a solver to fill it");
});

test("the limit a bridge order is signed with is never under the simulation's, whether or not an approval was just sent", async () => {
  setup({ chains: "arbitrum,base,ethereum,optimism", perDay: "none" });
  const want = (0x30000n * 3n) / 2n + 50_000n; // 0x30000: what the stand-in simulation says the order used
  const give = 5n * 10n ** 17n;
  for (const chain of ["base", "arbitrum", "ethereum", "optimism"]) {
    const chainOut = chain === "base" ? "arbitrum" : "base";
    // ETH (no approval), USDC with its approval already open, and USDC that is approved first
    for (const [native, open, steps] of [[true, false, 1], [false, true, 1], [false, false, 2]]) {
      const w = world({ chain, chainOut, ...(native ? { native, give, take: usdcUnits(1240), logOrder: false } : {}), ...(open ? { allowance: usdcUnits(1000), receipts: ["success"] } : {}), chainOpts: { estimate: 60_000n } });
      const signed = signedLimits(w.c, 60_000n);
      const { prepared } = await B.runBridge(req({ chain, toChain: chainOut, ...(native ? { asset: "ETH", amount: "0.5", receive: "USDC" } : {}) }), {}, w.deps);
      await prepared.execute();
      assert.equal(signed.length, steps, `${chain} native=${native} open=${open}`);
      assert.equal(signed.at(-1).gas, want, `${chain} native=${native} open=${open}`);
    }
  }
});
