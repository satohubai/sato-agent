// A trade that looks like a bad deal is flagged and the owner chooses (`trade_warnings`: "ask", the default, or "auto"). Offline: the
// chain modules are injected, as in test/swap-run.test.js. What must stay a refusal is tested next to it.

import assert from "node:assert/strict";
import test from "node:test";
import { freshHome, raisesInForce } from "./helpers.js";

freshHome();
const { initWallet } = await import("../src/wallet.js");
const { loadPolicy, setPolicy: setPolicyAt } = await import("../src/policy.js");
const { Refused, NeedsApproval } = await import("../src/errors.js");
const { PriceUnavailable } = await import("../src/price.js");
const { PlanStale, WSOL_MINT } = await import("../src/swap/solana.js");
const { USDC_MINT } = await import("../src/solana.js");
const { prepareSwap, runSwap, swapLines, chooseSlippage } = await import("../src/swap/run.js");
const W = await import("../src/swap/warnings.js");

initWallet();
raisesInForce(setPolicyAt)({ chains: "base,solana", perTx: "100", perDay: "300", maxTradesPerDay: "50", swaps: "on" });

const withSetting = (trade_warnings, more = {}) => ({ ...loadPolicy(), trade_warnings, ...more });
const ASK = withSetting("ask");
const AUTO = withSetting("auto");
const NO_DOLLAR_LIMITS = (setting) => withSetting(setting, { max_usd_per_tx: null, max_usd_per_day: null });

const price = (asset, usd) => async () => ({ asset, usd, updated_at: "2026-10-09T00:00:00Z", age_s: 20, source: "chainlink:base:0x7104" });
const noPrice = async () => {
  throw new PriceUnavailable("the reading is too old");
};
const codes = (list) => list.map((w) => w.code);
const caught = (p) => p.then(() => assert.fail("expected it to stop"), (e) => e);
const rulesOf = async (p) => {
  const e = await caught(p);
  assert.ok(e instanceof Refused, String(e));
  return e.refusals.map((r) => r.rule);
};

const units = (n, dec) => BigInt(Math.round(n * 10 ** dec));
const ROUTER = "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5";
/** A verified Base plan, USDC to ETH, with what a test changes on it. */
const basePlan = ({ sell = 10, out = 0.004, usd = 10, ...more } = {}) => ({
  verified: true, venue: "kyberswap", route_id: "rt_test", receipt_url: null, from: "USDC", to: "ETH",
  token_in: { symbol: "USDC", decimals: 6, native: false }, token_out: { symbol: "ETH", decimals: 18, native: true },
  amount_in: units(sell, 6), quoted_out: units(out, 18), min_out: units(out * 0.99, 18), slippage_bps: 50, usd, router: ROUTER,
  approval: { needed: true, spender: ROUTER, amount: units(sell, 6) },
  fee: { bps: 15, recipient: "0xcEE53Eb001d4d1743EF9df333Dcf45bC38622bE9", disclosure: "fee sentence" },
  simulation: { source: "eth_simulateV1", in_delta: -units(sell, 6), out_delta: units(out, 18) },
  ...more,
});
const BUY_ETH = { chain: "base", from: "USDC", to: "ETH", amount: "10" };
function baseRig(policy, plan = {}, more = {}) {
  const signed = [];
  return { signed, deps: { policy, oraclePrice: price("ETH", 2500), planAndVerifyBaseSwap: async () => basePlan(plan), executeBaseSwap: async (_p, d) => (signed.push(d), { tx: "0x1", warnings: [] }), ...more } };
}

const hubBody = (extra = {}) => ({ mode: "recommend", chain: "Solana", token_in: USDC_MINT, token_out: WSOL_MINT, amount_in: "11000000", venue: "jupiter-aggregator", sato_fee_bps: 15, sato_fee_tier: "major", disclosure: "fee", route_id: "rt_s", ...extra });
const BUY_SOL = { chain: "solana", from: "USDC", to: "SOL", amount: "11" };
/** `outs`: what each plan in turn pays, in SOL. The first `stale` signings find the plan too old. */
function solRig(policy, { outs = [0.1], stale = 0, body = {}, found, ...more } = {}) {
  const signed = [];
  let built = 0;
  let tries = 0;
  const deps = {
    policy, solDeps: {}, oraclePrice: price("SOL", 110),
    callTool: async () => ({ structured: hubBody(body) }),
    verifySignature: async () => ({ ok: true }),
    verifySolanaSwapPlan: async () => ({ simulated: { ok: true } }),
    planSolanaSwap: async () => {
      const out = units(outs[Math.min(built++, outs.length - 1)], 9);
      return { agent: "A", from: "USDC", to: "SOL", amount_in: "11000000", quote: { out_amount: String(out), min_out: String((out * 995n) / 1000n), slippage_bps: 50 }, disclosure: ["line"] };
    },
    executeSolanaSwap: async (_p, d) => {
      if (tries++ < stale) throw new PlanStale("old");
      signed.push({ ...d, recorded: d.checkFindings(found ?? []) });
      return { tx: "sig" };
    },
    ...more,
  };
  return { deps, signed, built: () => built };
}

// ---------------------------------------------------------------- the words and the bands

test("one place holds the bands: a note under 3%, caution from 3%, high from 10%, and an unreadable figure is caution", () => {
  assert.deepEqual([0, 2.99, 3, 9.99, 10, 60, null, NaN].map(W.severityOf), ["info", "info", "caution", "caution", "high", "high", "caution", "caution"]);
});

test("a finding's public code has no band in it, and the approval keeps the band", () => {
  const f = W.finding("quote_off_market_upto_5pct", "caution", "text");
  assert.equal(W.warningsOf([f])[0].code, "quote_off_market");
  assert.deepEqual(Object.keys(W.warningsOf([f])[0]), ["code", "severity", "message"]);
  assert.equal(f.approval_code, "quote_off_market_upto_5pct");
});

test("only caution and high ask; a note never does, and with \"auto\" nothing does", () => {
  const all = ["info", "caution", "high"].map((s) => W.finding(s, s, s));
  assert.deepEqual(codes(W.stoppingFindings(ASK, all)), ["caution", "high"]);
  assert.deepEqual(W.stoppingFindings(AUTO, all), []);
});

test("Sato Hub's warnings: a missing field is none, an unknown code or severity is caution, and its text is cleaned", () => {
  for (const raw of [undefined, null, "x", {}, [null, 3, "x"]]) assert.deepEqual(W.hubFindings(raw), []);
  const [f] = W.hubFindings([{ code: "brand_new", severity: "worst", message: "one\u001b[31m two" }]);
  assert.equal(f.severity, "caution");
  assert.ok(!f.message.includes("\u001b"));
  assert.equal(W.askingFindings([f]).length, 1);
});

// ---------------------------------------------------------------- slippage (A10, A11, A12)

test("slippage: any figure from 1 to 9999 is the owner's to choose; a cap of theirs still binds", () => {
  assert.equal(chooseSlippage({ flag: 9999, longTail: false }).bps, 9999);
  for (const flag of [0, 10_000, 1.5]) assert.throws(() => chooseSlippage({ flag, longTail: false }), /from 1 to 9999/);
  assert.deepEqual(chooseSlippage({ cap: 20, longTail: false }), { bps: 20, source: "owner_cap", default_bps: 50 }, "a cap below the default is used, and says so");
});

test("slippage above 300 bps: asked with the worst case in dollars, or shown and recorded on \"auto\"", async () => {
  const req = { ...BUY_ETH, slippageBps: 2500 };
  const ask = baseRig(ASK);
  const e = await caught(runSwap(req, {}, ask.deps));
  assert.ok(e instanceof NeedsApproval);
  assert.match(e.message, /slippage is 2500 bps \(25%\).*about \$2\.5 of a \$10 trade/);
  assert.ok(e.message.includes(W.TRADE_WARNINGS_AUTO), "how to stop being asked");
  assert.equal(e.warnings[0].severity, "high");

  const auto = baseRig(AUTO);
  const { prepared } = await runSwap(req, {}, auto.deps);
  await prepared.execute();
  assert.deepEqual(codes(prepared.display.warnings), ["slippage_over_300_bps"]);
  assert.deepEqual(prepared.display.confirm_reasons, []);
  assert.deepEqual(auto.signed[0].warnings, prepared.display.warnings, "the ledger row gets the same list");
  assert.match(swapLines(prepared.display).join("\n"), /Warning \(high\): the slippage is 2500 bps/);
});

// ---------------------------------------------------------------- the price (D5, D6, D20)

test("Base, a quote far from Chainlink: asked, or done with the figures on \"auto\"; a dry run shows it and never asks", async () => {
  const far = { out: 0.003 }; // $3,333 for an ETH at $2,500
  const e = await caught(runSwap(BUY_ETH, {}, baseRig(ASK, far).deps));
  assert.ok(e instanceof NeedsApproval);
  assert.ok(e.intent.confirm_reasons.some((c) => /^quote_off_market_upto_/.test(c)));
  const auto = baseRig(AUTO, far);
  const { prepared } = await runSwap(BUY_ETH, {}, auto.deps);
  await prepared.execute();
  assert.equal(auto.signed.length, 1);
  assert.match(auto.signed[0].warnings.find((w) => w.code === "quote_off_market").message, /\$3333\.33.*\$2500/);
  const dry = await runSwap(BUY_ETH, { dryRun: true }, baseRig(ASK, far).deps);
  assert.deepEqual(codes(dry.prepared.display.warnings), ["quote_off_market"]);
});

test("a fair trade is not flagged and does not ask, in either setting", async () => {
  for (const policy of [ASK, AUTO]) {
    assert.deepEqual((await runSwap(BUY_ETH, {}, baseRig(policy).deps)).prepared.display.warnings, []);
    assert.deepEqual((await runSwap(BUY_SOL, {}, solRig(policy).deps)).prepared.display.warnings, []);
  }
});

test("no independent price: flagged, with the stablecoin amount still counted", async () => {
  const rig = baseRig(AUTO, {}, { oraclePrice: noPrice });
  const { prepared } = await runSwap(BUY_ETH, {}, rig.deps);
  await prepared.execute();
  assert.deepEqual(codes(prepared.display.warnings), ["no_independent_price"]);
  assert.equal(rig.signed[0].usdNotional, 10);
  assert.ok((await caught(runSwap(BUY_ETH, {}, baseRig(ASK, {}, { oraclePrice: noPrice }).deps))) instanceof NeedsApproval);
});

test("a value nobody can read is recorded as unknown, never as $0; it is said only when there is a dollar limit to miss", async () => {
  const req = { chain: "solana", from: "SOL", to: "USDC", amount: "0.1" };
  const body = { token_in: WSOL_MINT, token_out: USDC_MINT, amount_in: "100000000" };
  const unreadable = (policy) => {
    const rig = solRig(policy, { body, oraclePrice: noPrice });
    rig.deps.planSolanaSwap = async () => ({ agent: "A", from: "SOL", to: "USDC", amount_in: "100000000", quote: { out_amount: "0", min_out: "0", slippage_bps: 50 }, disclosure: [] });
    return rig;
  };
  const limited = unreadable(AUTO);
  const { prepared } = await runSwap(req, {}, limited.deps);
  await prepared.execute();
  assert.equal(prepared.display.usd_held_to_limits, null);
  assert.equal(limited.signed[0].unpriced, true);
  assert.ok(!("usdNotional" in limited.signed[0]));
  assert.ok(codes(prepared.display.warnings).includes("not_counted_in_limits"));
  assert.match(swapLines(prepared.display).join("\n"), /Dollar value: not known/);
  const free = await runSwap(req, {}, unreadable(NO_DOLLAR_LIMITS("auto")).deps);
  assert.ok(!codes(free.prepared.display.warnings).includes("not_counted_in_limits"));
});

// ---------------------------------------------------------------- selling it again (D1, D2)

test("a token that does not sell back is the highest warning and the buy can go ahead", async () => {
  const plan = { sell_back: { checked: false, problem: { code: "cannot_sell_back", message: "the simulated sale of this token fails", observed: null }, loss_bps: null } };
  assert.ok((await caught(runSwap(BUY_ETH, {}, baseRig(ASK, plan).deps))) instanceof NeedsApproval);
  const rig = baseRig(AUTO, plan);
  const { prepared } = await runSwap(BUY_ETH, {}, rig.deps);
  await prepared.execute();
  assert.equal(rig.signed[0].warnings[0].code, "cannot_sell_back");
  assert.equal(rig.signed[0].warnings[0].severity, "high");
});

// ---------------------------------------------------------------- Sato Hub's warnings on a swap

test("Sato Hub's \"no record\" warnings are shown and recorded, and do not ask", async () => {
  const warnings = [{ code: "token_out_unknown", severity: "caution", message: "No record of this token." }, { code: "venue_unknown", severity: "caution", message: "No record of this venue." }];
  const rig = solRig(ASK, { body: { warnings } });
  const { prepared } = await runSwap(BUY_SOL, {}, rig.deps);
  await prepared.execute();
  assert.deepEqual(codes(prepared.display.warnings), ["token_out_unknown", "venue_unknown"]);
  assert.deepEqual(codes(rig.signed[0].recorded), ["token_out_unknown", "venue_unknown"]);
});

// ---------------------------------------------------------------- a quote that changes before signing

test("Solana, the quote expired and the new one pays less: on \"auto\" it goes on once, with what changed", async () => {
  const rig = solRig(AUTO, { outs: [0.1, 0.095], stale: 1 });
  const { prepared } = await runSwap(BUY_SOL, {}, rig.deps);
  const r = await prepared.execute();
  assert.equal(rig.signed.length, 1, "signed once");
  assert.equal(rig.built(), 2);
  assert.equal(r.rebuilt.quoted, "0.095");
  assert.ok(codes(rig.signed[0].warnings).includes("quote_moved"));
  assert.deepEqual(prepared.display.warnings, rig.signed[0].warnings);
});

test("Solana, asked about flagged trades: a rebuilt quote with something new to say is never signed", async () => {
  const rig = solRig(ASK, { outs: [0.1, 0.05], stale: 1 });
  const { prepared } = await runSwap(BUY_SOL, {}, rig.deps);
  assert.deepEqual(await rulesOf(prepared.execute()), ["confirm_reasons_changed"]);
  assert.equal(rig.signed.length, 0);
});

test("the last check before signing finds something new: stops when the owner is asked, is recorded on \"auto\"", async () => {
  const found = [W.finding("one_time_cost_above_trade", "high", "costs more than it buys")];
  const ask = solRig(ASK, { found });
  assert.deepEqual(await rulesOf((await runSwap(BUY_SOL, {}, ask.deps)).prepared.execute()), ["confirm_reasons_changed"]);
  assert.equal(ask.signed.length, 0);
  const auto = solRig(AUTO, { found });
  await (await runSwap(BUY_SOL, {}, auto.deps)).prepared.execute();
  assert.deepEqual(codes(auto.signed[0].recorded), ["one_time_cost_above_trade"]);
});

test("a plan that is always too old is tried three times on \"auto\", twice when asked, and anything but \"too old\" is never tried again", async () => {
  const auto = solRig(AUTO, { stale: 9 });
  assert.ok((await caught((await runSwap(BUY_SOL, {}, auto.deps)).prepared.execute())) instanceof PlanStale);
  assert.equal(auto.built(), 3);
  const ask = solRig(ASK, { stale: 9 });
  await caught((await runSwap(BUY_SOL, {}, ask.deps)).prepared.execute());
  assert.equal(ask.built(), 2);
  let sent = 0;
  const failing = solRig(AUTO, { executeSolanaSwap: async () => (sent++, Promise.reject(new Error("may have landed"))) });
  await caught((await runSwap(BUY_SOL, {}, failing.deps)).prepared.execute());
  assert.equal(sent, 1);
});

test("`--min-out` holds on the rebuilt quote, also on \"auto\"", async () => {
  const rig = solRig(AUTO, { outs: [0.1, 0.095], stale: 1 });
  const p = await prepareSwap(BUY_SOL, { ...rig.deps, minOut: "0.099" });
  await caught(p.execute());
  assert.equal(rig.signed.length, 0);
});

// ---------------------------------------------------------------- what stays a refusal

test("Solana: an answer signed with a revoked key is refused on \"ask\" and on \"auto\", and nothing is signed", async () => {
  const revoked = { verifySignature: () => Promise.reject(Object.assign(new Error("revoked"), { code: "key_revoked" })), body: { meta: { signature: { kid: "x", signed_at: new Date().toISOString() } } } };
  for (const choice of [ASK, AUTO]) {
    const rig = solRig(choice, revoked);
    const err = await caught(runSwap(BUY_SOL, {}, rig.deps));
    assert.deepEqual(err.refusals?.map((r) => r.rule), ["signing_key_revoked"], String(err?.stack ?? err));
    assert.equal(rig.signed.length, 0);
  }
});

test("Solana: an answer whose signature cannot be checked goes ahead on \"auto\", shown and recorded; \"ask\" asks once, and its code does not cover a worse find", async () => {
  const bad = { verifySignature: () => Promise.reject(new Error("bad_signature")) };
  const auto = solRig(AUTO, bad);
  const { prepared } = await runSwap(BUY_SOL, {}, auto.deps);
  assert.ok(codes(prepared.display.warnings).includes("signature_unverified"));
  await prepared.execute();
  assert.equal(auto.signed.length, 1);
  assert.ok(codes(auto.signed[0].recorded).includes("signature_unverified"));
  const asked = await caught(runSwap(BUY_SOL, {}, solRig(ASK, bad).deps));
  assert.ok(asked instanceof NeedsApproval);
  assert.deepEqual(asked.intent.confirm_reasons, ["signature_unverified"]);
  const same = solRig(ASK, bad);
  await (await runSwap(BUY_SOL, { approve: asked.approval.code }, same.deps)).prepared.execute();
  assert.equal(same.signed.length, 1, "asked once, then done");
  const again = await caught(runSwap(BUY_SOL, {}, solRig(ASK, bad).deps));
  const worse = solRig(ASK, { ...bad, outs: [0.05] });
  assert.ok((await caught(runSwap(BUY_SOL, { approve: again.approval.code }, worse.deps))) instanceof NeedsApproval);
  assert.equal(worse.signed.length, 0);
});

test("still refused on \"auto\": an answer about another swap, the owner's own limits and slippage cap", async () => {
  assert.ok((await rulesOf(runSwap(BUY_SOL, {}, solRig(AUTO, { body: { token_out: USDC_MINT } }).deps))).length);
  assert.ok((await rulesOf(runSwap({ ...BUY_ETH, amount: "150" }, {}, baseRig(AUTO).deps))).includes("max_usd_per_tx"));
  assert.ok((await rulesOf(runSwap({ ...BUY_ETH, slippageBps: 200 }, {}, baseRig(withSetting("auto", { max_slippage_bps: 100 })).deps))).length);
});

test("`approval: ask` with \"auto\": one code for the trade as shown, flags and all; a worse quote is a new question, a different trade is refused", async () => {
  const policy = withSetting("auto", { approval: "ask" });
  const e = await caught(runSwap(BUY_ETH, {}, baseRig(policy, { out: 0.0036 }).deps)); // 11.1% off
  assert.ok(e instanceof NeedsApproval);
  assert.deepEqual(e.intent.confirm_reasons, ["quote_off_market_upto_12pct"]);
  assert.deepEqual(codes(e.warnings), ["quote_off_market"]);
  const same = baseRig(policy, { out: 0.0036 });
  await (await runSwap(BUY_ETH, { approve: e.approval.code }, same.deps)).prepared.execute();
  assert.equal(same.signed.length, 1, "asked once, then done");
  // a code for the trade as shown, and a quote that got worse in between
  const again = await caught(runSwap(BUY_ETH, {}, baseRig(policy, { out: 0.0036 }).deps));
  const worse = baseRig(policy, { out: 0.003 });
  const w = await caught(runSwap(BUY_ETH, { approve: again.approval.code }, worse.deps));
  assert.ok(w instanceof NeedsApproval);
  assert.match(w.intent.confirm_reasons[0], /^quote_off_market_upto_3\dpct$/);
  assert.notEqual(w.approval.code, again.approval.code);
  await caught(runSwap({ ...BUY_ETH, amount: "20" }, { approve: again.approval.code }, worse.deps));
  assert.equal(worse.signed.length, 0);
});

test("`approval: ask` still asks for every swap, flagged or not, and does not offer the trade-warnings setting", async () => {
  const e = await caught(runSwap(BUY_ETH, {}, baseRig(withSetting("auto", { approval: "ask" })).deps));
  assert.ok(e instanceof NeedsApproval);
  assert.ok(!e.message.includes(W.TRADE_WARNINGS_AUTO));
});
