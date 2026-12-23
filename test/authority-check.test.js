// checkAgainstGrant is pure: every rule of the grant, with no file and no clock.
import test from "node:test";
import assert from "node:assert/strict";
import { checkAgainstGrant } from "../src/authority/check.js";
import { effectiveGrant, exposure, normalizeGrant } from "../src/authority/grants.js";
import { newJob, normalizeTerms, termsDigest } from "../src/authority/jobs.js";

const NOW = Date.parse("2027-03-10T12:00:00Z");
const HOUR = 3_600_000;
const BASE = { chains: ["base", "solana"], operations: ["send", "x402", "swap", "bridge", "order", "checkout"], max_usd_per_tx: 50, max_usd_per_day: 100 };
const grant = (more = {}) => normalizeGrant({ ...BASE, ...more });
const terms = (more = {}) => normalizeTerms({ operation: "send", chain: "base", asset: "USDC", usd: 10, payee: "0xAbC", ...more });
const rules = (g, t, ctx = {}) => checkAgainstGrant(g, t, { now: NOW, jobs: [], ...ctx }).map((r) => r.rule);
const job = (more = {}, state = "settled", ageHours = 1) => {
  const t = terms(more);
  const at = NOW - ageHours * HOUR;
  const j = newJob({ owner_scope: "local", client: "cli", terms: t, revision: 1, now: at, state, usd_micro: t.usd === null ? 0 : Math.round(t.usd * 1e6) });
  return state === "settled" ? { ...j, counted_at: new Date(at).toISOString() } : j;
};

test("inside the grant there is no refusal and no question", () => {
  assert.deepEqual(rules(grant(), terms()), []);
  assert.deepEqual(rules(grant({ approval: "ask" }), terms()), [], "the owner's ask mode is a property of the grant, not a refusal and not a new prompt");
});

test("no grant, an ended grant, no chains, another chain, another operation", () => {
  assert.deepEqual(rules(null, terms()), ["limits_not_set"]);
  assert.deepEqual(rules(grant({ expires_at: "2027-03-10T12:00:00Z" }), terms()), ["grant_expired"]);
  assert.deepEqual(rules(grant({ expires_at: "2027-03-10T12:00:01Z" }), terms()), []);
  assert.deepEqual(rules(grant({ chains: [] }), terms()), ["chains_not_set"]);
  assert.deepEqual(rules(grant(), terms({ chain: "polygon" })), ["chain_not_allowed"]);
  assert.deepEqual(rules(grant(), terms({ chain: null })), ["chain_not_allowed"]);
  assert.deepEqual(rules(grant({ operations: ["send"] }), terms({ operation: "bridge" })), ["operation_not_allowed"]);
  assert.deepEqual(rules(grant({ operations: ["send"], off: ["swap"] }), terms({ operation: "swap", slippage_bps: 50 })), ["swaps_not_enabled"]);
  assert.deepEqual(rules(grant({ operations: ["send"], off: ["bridge"] }), terms({ operation: "bridge" })), ["bridges_not_enabled"]);
  assert.deepEqual(rules(grant(), terms({ operation: "withdraw-everything" })), ["operation_not_allowed"]);
});

test("asset and payee allowlists", () => {
  const assets = [{ chain: "base", asset: "USDC" }];
  assert.deepEqual(rules(grant({ assets }), terms()), []);
  assert.deepEqual(rules(grant({ assets }), terms({ asset: "WETH" })), ["asset_not_allowed"]);
  assert.deepEqual(rules(grant({ assets }), terms({ chain: "solana" })), ["asset_not_allowed"]);
  assert.deepEqual(rules(grant({ payees: ["0xABC"] }), terms({ payee: "0xabc" })), [], "an EVM address compares without case");
  assert.deepEqual(rules(grant({ payees: ["0xabc"] }), terms({ payee: "0xdef" })), ["allow_recipients"]);
  assert.deepEqual(rules(grant({ payees: ["0xabc"] }), terms({ payee: null })), ["allow_recipients"]);
  assert.deepEqual(rules(grant({ payees: ["SoLaNa1"] }), terms({ chain: "solana", payee: "solana1" })), ["allow_recipients"], "a Solana address keeps its case");
  assert.deepEqual(rules(grant({ payees: [] }), terms({ operation: "swap", payee: "0xrouter", slippage_bps: 10 })), [], "a swap comes back to the agent");
});

test("per transaction and rolling 24 hours, to the micro-dollar, fees included", () => {
  assert.deepEqual(rules(grant(), terms({ usd: 50 })), []);
  assert.deepEqual(rules(grant(), terms({ usd: 50.0000001 })), ["max_usd_per_tx"]);
  assert.deepEqual(rules(grant(), terms({ usd: 49, max_cost_usd: 51 })), ["max_usd_per_tx"]);
  assert.deepEqual(rules(grant(), terms({ usd: 40 }), { jobs: [job({ usd: 30 }), job({ usd: 30 })] }), []);
  assert.deepEqual(rules(grant(), terms({ usd: 40.000001 }), { jobs: [job({ usd: 30 }), job({ usd: 30 })] }), ["max_usd_per_day"]);
  assert.deepEqual(rules(grant({ max_usd_per_day: 0.3 }), terms({ usd: 0.2 }), { jobs: [job({ usd: 0.1 })] }), [], "0.1 + 0.2 fits 0.3");
  assert.deepEqual(rules(grant(), terms({ usd: 0 })), ["amount"]);
  assert.deepEqual(rules(grant({ max_usd_per_tx: null, max_usd_per_day: null }), terms({ usd: 1e9 })), []);
});

test("what counts, and for how long", () => {
  const at = (state, hours) => exposure([job({ usd: 7 }, state, hours)], NOW).usd_micro / 1e6;
  assert.equal(at("settled", 23), 7);
  assert.equal(at("settled", 25), 0);
  assert.equal(at("reserved", 23), 7);
  assert.equal(at("reserved", 25), 0, "never sent: it stops holding room after a day");
  assert.equal(at("dispatched", 25), 7);
  assert.equal(at("held", 2400), 7);
  assert.equal(exposure([job({ usd: 7 }, "held", 2400)], NOW).held_micro, 7_000_000);
  const failed = { ...job({ usd: 7 }, "held", 1), state: "failed", reservation: null };
  assert.equal(exposure([failed], NOW).usd_micro, 0);
  assert.equal(exposure([job({ usd: 7 }, "refused", 1)], NOW).usd_micro, 0);
});

test("count, turnover, fee and slippage caps", () => {
  const swap = (more = {}) => terms({ operation: "swap", slippage_bps: 50, ...more });
  const two = [job({ operation: "swap" }), job({ operation: "swap" })];
  assert.deepEqual(rules(grant({ max_swaps_per_day: 3 }), swap(), { jobs: two }), []);
  assert.deepEqual(rules(grant({ max_swaps_per_day: 2 }), swap(), { jobs: two }), ["max_trades_per_day"]);
  assert.deepEqual(rules(grant({ max_slippage_bps: 50 }), swap()), []);
  assert.deepEqual(rules(grant({ max_slippage_bps: 49 }), swap()), ["max_slippage_bps"]);
  assert.deepEqual(rules(grant({ max_slippage_bps: 49 }), swap({ slippage_bps: null })), ["max_slippage_bps"], "a cap that cannot be checked refuses");
  assert.deepEqual(rules(grant({ max_turnover_usd_per_day: 30 }), swap(), { jobs: two }), []);
  assert.deepEqual(rules(grant({ max_turnover_usd_per_day: 29 }), swap(), { jobs: two }), ["max_turnover_usd_per_day"]);
  assert.deepEqual(rules(grant({ max_turnover_usd_per_day: 5 }), terms(), { jobs: two }), [], "a send is not turnover");
  assert.deepEqual(rules(grant({ max_fee_usd: 1 }), terms({ usd: 10, max_cost_usd: 11 })), []);
  assert.deepEqual(rules(grant({ max_fee_usd: 1 }), terms({ usd: 10, max_cost_usd: 11.01 })), ["max_fee_usd"]);
  assert.deepEqual(rules(grant({ max_fee_usd: 1 }), terms()), ["cost_unknown"]);
});

test("an asset with no price needs a cap in its own units, per chain, asset and recipient, over a rolling 24 hours", () => {
  const t = (more = {}) => terms({ usd: null, asset: "0xMEME", amount_units: "600", ...more });
  assert.deepEqual(rules(grant(), t()), ["no_price"]);
  const cap = { chain: "base", asset: "0xmeme", per_24h_units: "1000" };
  const g = grant({ unit_caps: [cap] });
  assert.deepEqual(rules(g, t()), []);
  assert.deepEqual(rules(g, t({ chain: "solana" })), ["no_price"]);
  assert.deepEqual(rules(g, t({ asset: "0xother" })), ["no_price"]);
  assert.deepEqual(rules(g, t({ amount_units: null })), ["amount"]);
  assert.deepEqual(rules(g, t({ amount_units: "0" })), ["amount"]);
  const spent = (hours) => job({ usd: null, asset: "0xmeme", amount_units: "600" }, "settled", hours);
  assert.deepEqual(rules(g, t(), { jobs: [spent(23)] }), ["unit_cap_per_day"]);
  assert.deepEqual(rules(g, t({ amount_units: "400" }), { jobs: [spent(23)] }), []);
  assert.deepEqual(rules(g, t(), { jobs: [spent(25)] }), [], "a used-up cap frees as the spend ages out");
  assert.deepEqual(rules(g, t(), { jobs: [job({ usd: null, asset: "0xmeme", amount_units: "600" }, "held", 9000)] }), ["unit_cap_per_day"], "a held spend keeps counting");
  assert.deepEqual(rules(g, t(), { jobs: [job({ usd: null, asset: "0xmeme", amount_units: "600" }, "dispatched", 25)] }), ["unit_cap_per_day"]);
  assert.deepEqual(rules(g, t(), { jobs: [job({ usd: null, asset: "0xmeme", amount_units: "600" }, "reserved", 25)] }), []);
  assert.deepEqual(rules(grant({ unit_caps: [{ ...cap, per_tx_units: "599" }] }), t()), ["unit_cap_per_tx"]);
  assert.deepEqual(rules(grant({ unit_caps: [{ ...cap, payee: "0xabc" }] }), t()), []);
  assert.deepEqual(rules(grant({ unit_caps: [{ ...cap, payee: "0xfriend" }] }), t()), ["no_price"]);
  const big = "123456789012345678901234567890";
  assert.deepEqual(rules(grant({ unit_caps: [{ ...cap, per_24h_units: big }] }), t({ amount_units: big })), [], "units are exact");
});

test("stop, the delegated exits, the pause and a frozen folder", () => {
  const riskReducing = ["perps close", "passport cancel-claim"];
  const exit = (more = {}) => normalizeTerms({ operation: "perps close", ...more });
  assert.deepEqual(rules(grant(), terms(), { stopped: true }), ["kit_stopped"]);
  assert.deepEqual(rules(grant(), exit(), { stopped: true, riskReducing }), []);
  assert.deepEqual(rules(null, exit(), { stopped: true, riskReducing, paused_until: "2027-03-11T12:00:00Z", frozen: [{ rule: "ledger_altered", message: "x" }] }), [], "an exit is never held back");
  assert.deepEqual(rules(grant(), exit(), { stopped: true }), ["kit_stopped"], "no exit that was not delegated");
  assert.deepEqual(rules(grant(), exit({ payee: "0xabc" }), { stopped: true, riskReducing }), ["kit_stopped"], "an exit pays nobody");
  assert.deepEqual(rules(grant(), terms(), { stopped: true, riskReducing: ["send"] }), ["kit_stopped"], "a spend can never be delegated as an exit");
  assert.deepEqual(rules(grant(), terms(), { paused_until: "2027-03-11T12:00:00Z" }), ["spending_paused"]);
  assert.deepEqual(rules(grant(), terms(), { paused_until: "2027-03-10T11:00:00Z" }), []);
  assert.deepEqual(rules(grant(), terms(), { frozen: [{ rule: "ledger_altered", message: "x" }] }), ["ledger_altered"]);
});

test("a job that expired, and a raise that waits for its time", () => {
  assert.deepEqual(rules(grant(), terms({ expires_at: "2027-03-10T11:59:59Z" })), ["job_expired"]);
  const g = grant({ max_usd_per_tx: 5, scheduled: [{ effective_at: "2027-03-11T00:00:00Z", grant: BASE }] });
  assert.deepEqual(rules(g, terms()), ["max_usd_per_tx"]);
  assert.deepEqual(rules(g, terms(), { now: Date.parse("2027-03-11T00:00:00Z") }), []);
  assert.equal(effectiveGrant(g, NOW).max_usd_per_tx, 5);
});

test("terms: one shape, one digest, nothing unknown", () => {
  assert.equal(termsDigest(terms({ payee: "0xABC", amount_units: "007" })), termsDigest(terms({ payee: "0xabc", amount_units: 7n })));
  assert.notEqual(termsDigest(terms({ usd: 10 })), termsDigest(terms({ usd: 10.000001 })));
  assert.throws(() => normalizeTerms({ operation: "send", amount: "1" }), /unknown term/);
  assert.throws(() => normalizeTerms({ operation: "send", usd: "10" }), TypeError);
  assert.throws(() => normalizeTerms({ operation: "send", usd: -1 }), TypeError);
  assert.throws(() => normalizeTerms({ operation: "send", amount_units: "1.5" }), TypeError);
  assert.throws(() => normalizeTerms({ usd: 1 }), /operation/);
  assert.equal(normalizeTerms({ operation: "send" }).usd, null, "no price is null, never 0");
});
