// The runner (src/automation/runner.js) with a clock and a command runner given by the test: caps, missed runs, interrupted runs,
// stop, failures, price bounds and rebalancing. Nothing is started and no network is asked.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { freshHome } from "./helpers.js";

freshHome();
const { initWallet } = await import("../src/wallet.js");
const { buildRule } = await import("../src/automation/rules.js");
const { countedRuns, rebalanceLegs, runDue, spendsWithoutFee, usdInDay } = await import("../src/automation/runner.js");
const { commitRules, readRules, readState, runLines, runs, saveState } = await import("../src/automation/store.js");
const { record } = await import("../src/ledger.js");
const { runsPath } = await import("../src/automation/store.js");
const runLogFile = runsPath();
const { setStop } = await import("../src/stop.js");

initWallet();

const T0 = Date.parse("2027-01-01T00:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SEND = { do: "send", chain: "base", to: "0x1111111111111111111111111111111111111111", amount: "10", asset: "USDC" };

let n = 0;
/** Keep exactly this rule. */
function only(type, flags, extra = {}) {
  const id = `r${String(++n).padStart(8, "0")}`;
  const def = buildRule(type, flags);
  const rule = { id, ...def, created_at: new Date(T0).toISOString(), expires_at: null, enabled: true, paused: false, disabled_reason: null, pending: null, ...extra };
  commitRules(() => [rule], { status: "test", rule: id }, { fromNothing: true });
  return rule;
}
const rule = () => readRules().rules[0];
const mine = (id) => runs(runLines()).filter((r) => r.rule === id);
const states = (id) => mine(id).map((r) => r.state);

/** A command runner that records what it is asked and answers as told. */
function fake({ dry, real, price, balance } = {}) {
  const calls = [];
  return {
    calls,
    spent: () => calls.filter((c) => !c.dryRun && c.words[0] !== "balance"),
    price: async () => (typeof price === "function" ? price() : (price ?? 2500)),
    mid: async () => 2500,
    run: async (command, { dryRun = false } = {}) => {
      calls.push({ words: command.words, args: command.args, positionals: command.positionals, dryRun });
      if (command.words[0] === "balance") return { exit: 0, doc: balance, timedOut: false };
      if (dryRun) return dry?.(command) ?? { exit: 0, doc: { dry_run: true, usd: 10, sato_fee: { bps: 15 } }, timedOut: false };
      return real?.(command) ?? { exit: 0, doc: { status: "confirmed", hash: "0xabc" }, timedOut: false };
    },
  };
}
const tick = (io, at) => runDue({ io, clock: () => at });

test("a recurring rule runs on its schedule under its own id, and the same time never runs twice", async () => {
  const r = only("recurring", { ...SEND, schedule: "every 1h" });
  const io = fake();
  const first = await tick(io, T0);
  assert.deepEqual(first.runs.map((x) => [x.id, x.state]), [[`auto:${r.id}:2027-01-01T00:00:00.000Z`, "ok"]]);
  assert.deepEqual(io.spent()[0].args, ["--chain=base", `--to=${SEND.to}`, "--amount=10", "--asset=USDC", `--job-id=auto:${r.id}:2027-01-01T00:00:00.000Z`]);
  assert.deepEqual((await tick(io, T0 + 60_000)).runs, []);
  assert.equal(io.spent().length, 1);
});

test("the rule's daily cap: three buys of 10 under a cap of 25 run twice and the third is refused before the command", async () => {
  const r = only("recurring", { ...SEND, schedule: "every 1h", "max-usd-per-day": "25" });
  const io = fake();
  for (let i = 0; i < 3; i++) await tick(io, T0 + i * HOUR);
  assert.deepEqual(states(r.id), ["ok", "ok", "capped"]);
  assert.equal(io.spent().length, 2, "the command ran twice");
  assert.equal(mine(r.id)[0].usd, 10.015, "the declared amount plus the fee the command reports");
  assert.match(mine(r.id)[2].message, /over its cap of \$25/);
  assert.equal(rule().enabled, true, "a cap is not a failure");
  assert.equal((await tick(io, T0 + 25 * HOUR)).runs[0].state, "ok", "a day later there is room again");
});

const jobIdOf = (command) => command.args.find((a) => a.startsWith("--job-id="))?.slice("--job-id=".length);
/** A command that records its spend as the kit's own would: a ledger row under the job id it was given. */
const spending = (usd, at) => (command) => {
  record({ kind: "send", status: "submitted", usd, job_id: jobIdOf(command), ts: new Date(at()).toISOString() });
  return { exit: 0, doc: { status: "confirmed", hash: "0xabc" }, timedOut: false };
};

test("past runs count Sato Hub's fee from the ledger, as the run being checked does: a daily cap exactly reached refuses the next", async () => {
  for (const [cap, want] of [["20.03", ["ok", "ok", "capped"]], ["20.02", ["ok", "capped", "capped"]]]) {
    const r = only("recurring", { ...SEND, schedule: "every 1h", "max-usd-per-day": cap });
    let at = T0;
    const swapRow = (command) => {
      record({ kind: "swap", status: "submitted", usd: 10, sato_fee_bps: 15, job_id: jobIdOf(command), ts: new Date(at).toISOString() });
      return { exit: 0, doc: { status: "confirmed", hash: "0xabc" }, timedOut: false };
    };
    const io = fake({ real: swapRow });
    for (at of [T0, T0 + HOUR, T0 + 2 * HOUR]) await tick(io, at);
    assert.deepEqual(states(r.id), want, `a cap of $${cap}`);
    assert.equal(usdInDay(runs(runLines()), r.id, at), io.spent().length * 10.015);
    assert.equal(spendsWithoutFee(r.id, at), 0);
  }
});

test("a swap row with no rate on it is counted at its amount and told apart; a send row has no fee to miss", async () => {
  const r = only("recurring", { ...SEND, schedule: "every 1h" });
  record({ kind: "swap", status: "submitted", usd: 10, job_id: `auto:${r.id}:2027-01-01T00:00:00.000Z`, ts: new Date(T0).toISOString() });
  record({ kind: "send", status: "submitted", usd: 5, job_id: `auto:${r.id}:2027-01-01T01:00:00.000Z`, ts: new Date(T0 + HOUR).toISOString() });
  assert.equal(usdInDay([], r.id, T0 + 2 * HOUR), 15);
  assert.equal(spendsWithoutFee(r.id, T0 + 2 * HOUR), 1);
});

test("every spending command of a rule is given the occurrence's job id", async () => {
  const r = only("recurring", { ...SEND, schedule: "every 1h" });
  const io = fake();
  await tick(io, T0);
  assert.equal(jobIdOf(io.spent()[0]), `auto:${r.id}:2027-01-01T00:00:00.000Z`);
});

test("a rule's caps are counted from the ledger, so editing or deleting the run log does not get past them", async () => {
  const r = only("recurring", { ...SEND, schedule: "every 1h", "max-usd-per-day": "25" });
  let at = T0;
  const io = fake({ real: spending(10, () => at) });
  for (at of [T0, T0 + HOUR]) await tick(io, at);
  rmSync(runLogFile, { force: true });
  assert.equal(mine(r.id).length, 0, "the run log is gone");
  at = T0 + 2 * HOUR;
  assert.equal((await tick(io, at)).runs[0].state, "capped");
  assert.equal(io.spent().length, 2);

  const twice = only("recurring", { ...SEND, schedule: "every 1h", "max-runs": "2" });
  const io2 = fake({ real: spending(10, () => at) });
  for (at of [T0, T0 + HOUR]) await tick(io2, at);
  rmSync(runLogFile, { force: true });
  at = T0 + 2 * HOUR;
  assert.deepEqual((await tick(io2, at)).runs, []);
  assert.equal(io2.spent().length, 2);
  assert.equal(rule().id, twice.id);
  assert.equal(rule().enabled, false, "its two runs are made");
});

test("an occurrence asked again after the run log lost it comes back existing and counts once", async () => {
  const r = only("recurring", { ...SEND, schedule: "every 1h", "max-usd-per-day": "25", "max-runs": "2" });
  let at = T0;
  const made = new Set();
  const spend = spending(10, () => at);
  const io = fake({ real: (command) => (made.has(jobIdOf(command)) ? { exit: 0, doc: { job_id: jobIdOf(command), existing: true }, timedOut: false } : (made.add(jobIdOf(command)), spend(command))) });
  await tick(io, at);
  rmSync(runLogFile, { force: true });
  // The rule's own cursor is lost with it, so the same time comes round again.
  saveState(r.id, { cursor: T0 - 60_000 });
  const again = await tick(io, at);
  assert.deepEqual(again.runs.map((x) => [x.id, x.state, x.existing]), [[`auto:${r.id}:2027-01-01T00:00:00.000Z`, "ok", true]]);
  assert.equal(made.size, 1, "nothing was sent again");
  assert.equal(countedRuns(runs(runLines()), r.id), 1);
  at = T0 + HOUR;
  assert.equal((await tick(io, at)).runs[0].state, "ok", "one run of $10 counted, so there is room for one more");
});

test("the rule's per-run cap, and a USD cap with an amount nobody can price, refuse before the command", async () => {
  only("recurring", { ...SEND, schedule: "every 1h", "max-usd-per-run": "5" });
  const io = fake();
  assert.equal((await tick(io, T0)).runs[0].state, "capped");
  only("recurring", { ...SEND, schedule: "every 1h", "max-usd-per-run": "50" });
  const blind = fake({ dry: () => ({ exit: 0, doc: { dry_run: true, usd: null, unpriced: true }, timedOut: false }) });
  const run = (await tick(blind, T0)).runs[0];
  assert.deepEqual([run.state, /not known/.test(run.message)], ["refused", true]);
  assert.equal(io.spent().length + blind.spent().length, 0);
});

test("max_runs switches the rule off after its last run, and an expired rule does not run", async () => {
  const r = only("recurring", { ...SEND, schedule: "every 1h", "max-runs": "2" });
  const io = fake();
  for (let i = 0; i < 4; i++) await tick(io, T0 + i * HOUR);
  assert.equal(io.spent().length, 2);
  assert.deepEqual([rule().enabled, rule().disabled_reason], [false, "done: 2 runs made"]);
  only("recurring", { ...SEND, schedule: "every 1h" }, { expires_at: new Date(T0 + HOUR).toISOString() });
  await tick(io, T0 + HOUR);
  assert.deepEqual([io.spent().length, rule().disabled_reason], [2, "expired"]);
  assert.ok(r);
});

test("after three days down nothing is made up by default: every missed time is recorded and none runs", async () => {
  const r = only("recurring", { ...SEND, schedule: "daily at 09:00" });
  const io = fake();
  const back = T0 + 3 * DAY + 14 * HOUR;
  await tick(io, back);
  await tick(io, back + 60_000);
  assert.equal(io.spent().length, 0);
  assert.deepEqual(mine(r.id).map((x) => [x.state, x.count]), [["missed", 4]]);
  await tick(io, T0 + 4 * DAY + 9 * HOUR + 60_000);
  assert.equal(io.spent().length, 1, "the next time on the schedule runs as usual");
});

test("with --missed run_one one missed run is made up, once, and never a burst", async () => {
  const r = only("recurring", { ...SEND, schedule: "daily at 09:00", missed: "run_one" });
  const io = fake();
  const back = T0 + 3 * DAY + 14 * HOUR;
  for (let i = 0; i < 3; i++) await tick(io, back + i * 60_000);
  assert.equal(io.spent().length, 1);
  assert.deepEqual(mine(r.id).map((x) => [x.state, x.count ?? null]), [["missed", 3], ["ok", null]]);
  assert.equal(mine(r.id)[1].id, `auto:${r.id}:2027-01-04T09:00:00.000Z`);
});

test("a run that ended without saying what it did is unknown, counts against the caps and is not repeated", async () => {
  const r = only("recurring", { ...SEND, schedule: "every 1h", "max-usd-per-day": "15" });
  const io = fake({ real: () => ({ exit: 4, doc: null, timedOut: false }) });
  await tick(io, T0);
  await tick(io, T0 + 60_000);
  assert.deepEqual(states(r.id), ["unknown"]);
  await tick(io, T0 + HOUR);
  assert.deepEqual(states(r.id), ["unknown", "capped"]);
  assert.equal(io.spent().length, 1);
});

test("a run cut off before its end was recorded shows as unknown and its time never runs again", async () => {
  const r = only("recurring", { ...SEND, schedule: "every 1h" });
  const io = fake({ real: () => { throw new Error("the process died here"); } });
  await assert.rejects(tick(io, T0), /died/);
  assert.deepEqual(states(r.id), ["unknown"]);
  const again = fake();
  await tick(again, T0 + 60_000);
  assert.equal(again.calls.length, 0);
});

test("a dry run that needs approval or is refused means the command itself is never started", async () => {
  only("recurring", { ...SEND, schedule: "every 1h" });
  const asks = fake({ dry: () => ({ exit: 0, doc: { dry_run: true, would_need_approval: true }, timedOut: false }) });
  assert.equal((await tick(asks, T0)).runs[0].state, "needs_approval");
  only("recurring", { ...SEND, schedule: "every 1h" });
  const no = fake({ dry: () => ({ exit: 3, doc: { refused: [{ rule: "daily_limit" }] }, timedOut: false }) });
  assert.deepEqual((await tick(no, T0)).runs.map((x) => [x.state, x.rules]), [["refused", ["daily_limit"]]]);
  assert.equal(asks.spent().length + no.spent().length, 0);
});

test("with --max-failures 3 a rule that fails three times in a row switches itself off and says why; one success resets the count", async () => {
  const r = only("recurring", { ...SEND, schedule: "every 1h", "max-failures": "3" });
  let ok = false;
  const io = fake({ real: () => (ok ? { exit: 0, doc: {}, timedOut: false } : { exit: 1, doc: { sato_agent: { error: { message: "the node said no" } } }, timedOut: false }) });
  await tick(io, T0);
  await tick(io, T0 + HOUR);
  ok = true;
  await tick(io, T0 + 2 * HOUR);
  assert.equal(readState().rules[r.id].failures, 0);
  ok = false;
  for (let i = 3; i < 8; i++) await tick(io, T0 + i * HOUR);
  assert.equal(io.spent().length, 6);
  assert.equal(rule().enabled, false);
  assert.match(rule().disabled_reason, /3 failures in a row.*the node said no/);
});

test("a price condition does not fire on the wrong side or with no independent price", async () => {
  const r = only("when", { do: "status", price: "ETH", below: "2000" });
  const io = fake({ price: 2100 });
  await tick(io, T0);
  const blind = fake({ price: () => { throw new Error("the feed is stale"); } });
  await tick(blind, T0 + 60_000);
  assert.equal(io.calls.length + blind.calls.length, 0);
  assert.equal(readState().rules[r.id].last_check.met, null);
  const met = fake({ price: 1999 });
  await tick(met, T0 + 120_000);
  await tick(met, T0 + 180_000);
  assert.equal(met.calls.length, 1, "once");
  assert.match(rule().disabled_reason, /ran once/);
});

test("a repeating condition waits out its cooldown", async () => {
  only("when", { do: "status", price: "ETH", above: "2000", repeat: true, cooldown: "2h" });
  const io = fake({ price: 2500 });
  for (const at of [T0, T0 + HOUR, T0 + 2 * HOUR]) await tick(io, at);
  assert.equal(io.calls.length, 2);
});

test("a limit order whose price bound fails at execution does not swap, stays on, and fills when the bound is met", async () => {
  const r = only("limit", { chain: "base", from: "USDC", to: "ETH", amount: "10", "max-price": "2000" });
  let good = false;
  const bound = () => (good ? null : { exit: 3, doc: { refused: [{ rule: "price_bound" }] }, timedOut: false });
  const io = fake({ price: 1900, dry: bound });
  for (let i = 0; i < 4; i++) await tick(io, T0 + i * 2 * HOUR);
  assert.equal(io.spent().length, 0);
  assert.equal(rule().enabled, true, "the market not meeting the bound is not a failure");
  // The dry run passes and the quote has moved by the time of the real one.
  const moved = fake({ price: 1900, real: () => ({ exit: 3, doc: { refused: [{ rule: "price_bound" }] }, timedOut: false }) });
  await tick(moved, T0 + 10 * HOUR);
  assert.equal(mine(r.id).at(-1).state, "refused");
  assert.equal(rule().enabled, true);
  good = true;
  const filled = fake({ price: 1900 });
  await tick(filled, T0 + 12 * HOUR);
  assert.deepEqual(filled.spent()[0].args.filter((a) => a.startsWith("--min-out")), ["--min-out=0.005"]);
  assert.match(rule().disabled_reason, /ran once/);
});

test("a rebalance inside its drift threshold swaps nothing; outside it, sells come first and the number of swaps is capped", async () => {
  only("rebalance", { chain: "base", weights: "USDC=50,ETH=50", schedule: "every 1d", drift: "5" });
  const even = fake({ price: 2500, balance: { base: { usdc: "100", eth: "0.0408" } } });
  const quiet = await tick(even, T0);
  assert.deepEqual(quiet.runs.map((x) => [x.state, x.message]), [["ok", "Within the drift threshold: nothing to do."]]);
  assert.equal(even.spent().length, 0);

  const r = only("rebalance", { chain: "base", weights: "USDC=50,ETH=50", schedule: "every 1d" });
  const off = fake({ price: 2500, balance: { base: { usdc: "20", eth: "0.0808" } } });
  await tick(off, T0);
  assert.deepEqual(off.spent().map((c) => c.args), [["--chain=base", "--from=ETH", "--to=USDC", "--amount=0.036", `--job-id=auto:${r.id}:2027-01-01T00:00:00.000Z:1`]]);
  assert.equal(mine(r.id).length, 1);

  const three = { rebalance: { chain: "base", weights: { USDC: 20, ETH: 80 }, drift_pct: 5, max_swaps: 1, keep_gas_usd: 0 } };
  const plan = await rebalanceLegs(three, { io: fake({ price: 2500, balance: { base: { usdc: "100", eth: "0" } } }) });
  assert.deepEqual(plan.legs, [{ chain: "base", from: "USDC", to: "ETH", amount: "80" }]);
  const unread = await rebalanceLegs(three, { io: fake({ balance: { base: { error: "no answer" } } }) });
  assert.match(unread.unread, /could not be read/);
});

test("the dry run says what would run and writes nothing", async () => {
  const r = only("recurring", { ...SEND, schedule: "every 1h" });
  const io = fake();
  const seen = await runDue({ io, clock: () => T0, dry: true });
  assert.deepEqual(seen.due.map((d) => [d.rule, d.would]), [[r.id, "run"]]);
  assert.deepEqual([io.calls.length, mine(r.id).length, readState().rules[r.id]], [0, 0, undefined]);
});

test("a pay rule whose method is not GET or HEAD is given its own caps as --max-price, since its dry run can show no price", async () => {
  rmSync(runLogFile, { force: true });
  const unpriced = () => ({ exit: 0, doc: { dry_run: true, request_made: false, price_usd: null, terms: null }, timedOut: false });
  const paid = () => ({ exit: 0, doc: { status: 200, settled: true }, timedOut: false });
  const r = only("recurring", { do: "pay", url: "https://api.example/run", method: "POST", schedule: "every 1h", "max-usd-per-run": "2", "max-usd-per-day": "3" });
  const io = fake({ dry: unpriced, real: paid });
  const prices = () => io.spent().map((c) => c.args.filter((a) => a.startsWith("--max-price=")));
  await tick(io, T0);
  assert.deepEqual(states(r.id), ["ok"]);
  assert.deepEqual(io.calls.map((c) => [c.dryRun, c.args.filter((a) => a.startsWith("--max-price="))]), [[true, ["--max-price=2"]], [false, ["--max-price=2"]]]);
  assert.equal(mine(r.id)[0].usd, 2, "the most it may pay is what the caps are held to");
  // $2 of the day's $3 is used (from the run log: nothing is in the ledger here), so the next one may pay at most $1.
  await tick(io, T0 + HOUR);
  assert.deepEqual(prices(), [["--max-price=2"], ["--max-price=1"]]);
  await tick(io, T0 + 2 * HOUR);
  assert.deepEqual(states(r.id), ["ok", "ok", "capped"]);
  assert.equal(io.spent().length, 2);
  // A GET rule is quoted by its dry run; the payment that follows may ask another price, so it carries the cap.
  only("recurring", { do: "pay", url: "https://api.example/read", schedule: "every 1h", "max-usd-per-run": "20" });
  const get = fake();
  await tick(get, T0);
  assert.deepEqual(get.calls.map((c) => [c.dryRun, c.args.filter((a) => a.startsWith("--max-price="))]), [[true, []], [false, ["--max-price=20"]]]);
  // A rule with no USD cap is given no ceiling.
  only("recurring", { do: "pay", url: "https://api.example/free", schedule: "every 1h" });
  const uncapped = fake();
  await tick(uncapped, T0);
  assert.equal(uncapped.calls.some((c) => c.args.some((a) => a.startsWith("--max-price="))), false);
});

test("with a USD cap, `--amount all` runs for the amount the dry run showed, not for whatever is there when it executes", async () => {
  const sendAll = { ...SEND, amount: "all", schedule: "every 1h", "max-usd-per-run": "50" };
  const amounts = (io) => io.calls.map((c) => [c.dryRun, c.args.find((a) => a.startsWith("--amount="))]);
  const sent = only("recurring", sendAll);
  const send = fake({ dry: () => ({ exit: 0, doc: { dry_run: true, amount: "12.5", usd: 12.5 }, timedOut: false }) });
  await tick(send, T0);
  assert.deepEqual(amounts(send), [[true, "--amount=all"], [false, "--amount=12.5"]]);
  assert.deepEqual(states(sent.id), ["ok"]);
  only("recurring", { do: "swap", chain: "base", from: "0x1111111111111111111111111111111111111111", to: "USDC", amount: "all", schedule: "every 1h", "max-usd-per-day": "50" });
  const swap = fake({ dry: () => ({ exit: 0, doc: { dry_run: true, sell: { asset: "TOKEN", amount: "1000.25" }, usd_held_to_limits: 9 }, timedOut: false }) });
  await tick(swap, T0);
  assert.equal(amounts(swap)[1][1], "--amount=1000.25");
  const unsaid = only("recurring", sendAll);
  const blind = fake({ dry: () => ({ exit: 0, doc: { dry_run: true, usd: 12.5 }, timedOut: false }) });
  await tick(blind, T0);
  assert.deepEqual([states(unsaid.id), blind.spent().length], [["refused"], 0]);
  assert.match(mine(unsaid.id)[0].message, /how much `all` is/);
  // With no USD cap there is nothing to hold it to.
  only("recurring", { ...SEND, amount: "all", schedule: "every 1h" });
  const open = fake();
  await tick(open, T0);
  assert.equal(amounts(open)[1][1], "--amount=all");
});

const WHEN_SEND = { ...SEND, price: "ETH", above: "2000" };
const ONCE_RULES = [
  ["limit", { chain: "base", from: "USDC", to: "ETH", amount: "10", "max-price": "3000" }],
  ["stop", { chain: "base", from: "ETH", to: "USDC", amount: "0.01", trigger: "2600" }],
  ["when", WHEN_SEND],
];
const died = () => {
  throw new Error("the process died here");
};

test("a rule that runs once, cut off after `started`, is switched off instead of spending again", async () => {
  for (const [type, flags] of ONCE_RULES) {
    rmSync(runLogFile, { force: true });
    const r = only(type, flags);
    await assert.rejects(tick(fake({ real: died }), T0), /died/);
    assert.equal(rule().enabled, true, `${type}: the kill left it armed`);
    const again = fake();
    const seen = await runDue({ io: again, clock: () => T0 + 2 * HOUR, dry: true });
    assert.deepEqual(seen.due.map((d) => d.would), ["switch_off"], type);
    await tick(again, T0 + 2 * HOUR);
    await tick(again, T0 + 4 * HOUR);
    assert.equal(again.calls.length, 0, `${type}: not one further command`);
    assert.deepEqual([rule().id, rule().enabled], [r.id, false]);
    assert.match(rule().disabled_reason, /^fired: a run was started and its end is not known/);
  }
});

test("the ledger alone stops it: a command that outlived its run-due reserved, and the run log says nothing", async () => {
  rmSync(runLogFile, { force: true });
  const r = only("when", WHEN_SEND);
  record({ kind: "send", status: "submitted", usd: 10, job_id: `auto:${r.id}:once:${r.created_at}`, ts: new Date(T0).toISOString() });
  const io = fake();
  await tick(io, T0 + 2 * HOUR);
  assert.equal(io.calls.length, 0);
  assert.match(rule().disabled_reason, /^fired: the ledger has its spend/);
});

test("the job id of a rule that runs once is one per arming; a try given back gets the next number, and arming again starts over", async () => {
  rmSync(runLogFile, { force: true });
  const r = only("when", WHEN_SEND);
  const base = `auto:${r.id}:once:${r.created_at}`;
  const refused = fake({ real: (command) => {
    const row = record({ kind: "send", status: "submitted", usd: 10, job_id: jobIdOf(command), ts: new Date(T0).toISOString() });
    record({ id: row.id, status: "failed", reason: "nothing was sent" });
    return { exit: 1, doc: { sato_agent: { error: { message: "the node said no" } } }, timedOut: false };
  } });
  await tick(refused, T0);
  await tick(refused, T0 + 2 * HOUR);
  assert.deepEqual(refused.spent().map(jobIdOf), [base, `${base}:2`]);
  assert.equal(rule().enabled, true, "nothing was spent, so its one time is not used up");

  const good = fake();
  await tick(good, T0 + 4 * HOUR);
  assert.deepEqual(good.spent().map(jobIdOf), [`${base}:3`]);
  assert.equal(rule().enabled, false);

  // What `auto resume` writes: it is on again and armed from now.
  const armed_at = new Date(T0 + 5 * HOUR).toISOString();
  commitRules((rules) => rules.map((x) => ({ ...x, enabled: true, disabled_reason: null, armed_at })), { status: "test", rule: r.id });
  saveState(r.id, { fired_at: undefined });
  const more = fake();
  await tick(more, T0 + 6 * HOUR);
  await tick(more, T0 + 8 * HOUR);
  assert.deepEqual(more.spent().map(jobIdOf), [`auto:${r.id}:once:${armed_at}`]);
});

test("a spend reserved under this arming while the condition is read is asked for again by its own id, never a next one", async () => {
  rmSync(runLogFile, { force: true });
  const r = only("when", WHEN_SEND);
  const base = `auto:${r.id}:once:${r.created_at}`;
  // Another process's command reserves after `spent` looked and before the job id is chosen.
  const io = fake({
    price: () => {
      record({ kind: "send", status: "submitted", usd: 10, job_id: base, ts: new Date(T0).toISOString() });
      return 2500;
    },
    real: (command) => ({ exit: 0, doc: { job_id: jobIdOf(command), existing: true }, timedOut: false }),
  });
  const done = await tick(io, T0);
  assert.deepEqual(io.calls.map((c) => [jobIdOf(c), c.dryRun]), [[base, false]], "only the ask that answers `existing`: no `:2`, no dry run");
  assert.deepEqual(done.runs.map((x) => [x.state, x.existing]), [["ok", true]]);
  assert.equal(usdInDay(runs(runLines()), r.id, T0), 10, "one spend");
  assert.equal(rule().enabled, false);
  const next = fake();
  await tick(next, T0 + 2 * HOUR);
  assert.equal(next.calls.length, 0);
});

test("a repeating rule cut off after `started` fires again after its cooldown", async () => {
  rmSync(runLogFile, { force: true });
  only("when", { ...WHEN_SEND, repeat: true, cooldown: "1h" });
  await assert.rejects(tick(fake({ real: died }), T0), /died/);
  const again = fake();
  await tick(again, T0 + 2 * HOUR);
  assert.equal(again.spent().length, 1);
  assert.equal(rule().enabled, true);
});

test("when the rule cannot be switched off after its run, the run is still answered and the next look switches it off", async () => {
  rmSync(runLogFile, { force: true });
  only("when", WHEN_SEND);
  const file = join(dirname(runLogFile), "automation.json");
  let sealed = null;
  const io = fake({ real: () => {
    sealed = readFileSync(file, "utf8");
    writeFileSync(file, sealed + " "); // no longer what was sealed: nothing can write the rules
    return { exit: 0, doc: { status: "confirmed" }, timedOut: false };
  } });
  const done = await tick(io, T0);
  assert.deepEqual(done.runs.map((x) => x.state), ["ok"]);
  assert.match(done.runs[0].message, /could not be updated/);
  writeFileSync(file, sealed);
  assert.equal(rule().enabled, true);
  const next = fake();
  await tick(next, T0 + 2 * HOUR);
  assert.equal(next.calls.length, 0);
  assert.match(rule().disabled_reason, /^fired: it ran/);
});

const FAILS = () => ({ exit: 1, doc: { sato_agent: { error: { message: "the node said no" } } }, timedOut: false });
const MIN = 60_000;

test("by default nothing is capped: no failure count, no swap count, no cooldown", () => {
  const r = buildRule("recurring", { ...SEND, schedule: "every 1h" });
  assert.deepEqual([r.max_failures, r.caps.max_usd_per_run, r.caps.max_usd_per_day, r.caps.max_runs, r.caps.expires], [null, null, null, null, null]);
  assert.equal(buildRule("rebalance", { chain: "base", weights: "USDC=50,ETH=50", schedule: "every 1d" }).rebalance.max_swaps, null);
  assert.equal(buildRule("when", { do: "status", price: "ETH", above: "2000", repeat: true }).cooldown_ms ?? null, null);
  const big = buildRule("rebalance", { chain: "base", weights: "USDC=50,ETH=50", schedule: "every 1d", "max-swaps": "500", drift: "0", "keep-gas": "0", "max-failures": "5000" });
  assert.deepEqual([big.rebalance.max_swaps, big.rebalance.drift_pct, big.rebalance.keep_gas_usd, big.max_failures], [500, 0, 0, 5000]);
  assert.throws(() => buildRule("recurring", { ...SEND, schedule: "every 1h", "max-rules": "5" }), /--max-rules/);
});

test("a rule that keeps failing stays on and waits longer each time, from a minute to an hour; a success ends the wait", async () => {
  rmSync(runLogFile, { force: true });
  const r = only("recurring", { ...SEND, schedule: "every 1m" });
  let fails = true;
  const io = fake({ real: () => (fails ? FAILS() : { exit: 0, doc: {}, timedOut: false }) });
  const at = [];
  for (let i = 0; i < 600; i++) {
    const before = io.spent().length;
    await tick(io, T0 + i * MIN);
    if (io.spent().length > before) at.push(i);
  }
  assert.deepEqual(at, [0, 1, 3, 7, 15, 31, 63, 123, 183, 243, 303, 363, 423, 483, 543], "1, 2, 4, 8, 16, 32 and then 60 minutes apart");
  assert.equal(rule().enabled, true);
  assert.equal(mine(r.id).at(-1).retry_at, new Date(T0 + 603 * MIN).toISOString());
  fails = false;
  await tick(io, T0 + 603 * MIN);
  assert.deepEqual([readState().rules[r.id].failures, readState().rules[r.id].retry_at ?? null], [0, null]);
  await tick(io, T0 + 604 * MIN);
  assert.equal(io.spent().length, at.length + 2, "the next minute runs as usual");
});

test("--retry-wait is the owner's: none tries at every time on the schedule, a time waits that long", async () => {
  for (const [wait, want] of [["none", 10], ["3m", 4]]) {
    rmSync(runLogFile, { force: true });
    only("recurring", { ...SEND, schedule: "every 1m", "retry-wait": wait });
    const io = fake({ real: FAILS });
    for (let i = 0; i < 10; i++) await tick(io, T0 + i * MIN);
    assert.equal(io.spent().length, want, wait);
  }
});

test("a refusal by the dry run costs nothing, so it does not wait; the same one is recorded once an hour", async () => {
  rmSync(runLogFile, { force: true });
  const r = only("recurring", { ...SEND, schedule: "every 1m" });
  const io = fake({ dry: () => ({ exit: 3, doc: { refused: [{ rule: "daily_limit" }] }, timedOut: false }) });
  for (let i = 0; i <= 60; i++) await tick(io, T0 + i * MIN);
  assert.equal(io.calls.length, 61, "tried every time");
  assert.deepEqual(states(r.id), ["refused", "refused"]);
  assert.equal(rule().enabled, true);
});

test("a repeating condition with no cooldown runs at every look, also when looks are seconds apart", async () => {
  rmSync(runLogFile, { force: true });
  const r = only("when", { ...WHEN_SEND, repeat: true });
  const io = fake({ price: 2500 });
  for (let i = 0; i < 12; i++) await tick(io, T0 + i * 5_000);
  assert.equal(io.spent().length, 12);
  assert.equal(new Set(io.spent().map(jobIdOf)).size, 12, "each firing has its own job id");
  assert.equal(mine(r.id).length, 12);
});

test("a rebalance makes every swap it needs unless the owner capped them", async () => {
  const balance = { base: { usdc: "100", eth: "0", cbbtc: "0", weth: "0" } };
  const shape = { chain: "base", weights: { USDC: 40, ETH: 30, CBBTC: 30 }, drift_pct: 0, keep_gas_usd: 0 };
  const legs = async (max_swaps) => (await rebalanceLegs({ rebalance: { ...shape, max_swaps } }, { io: fake({ price: 2500, balance }) })).legs.length;
  assert.deepEqual([await legs(null), await legs(1)], [2, 1]);
});

/** A rule as v0.7.4 wrote it: no `format`, and that kit's own numbers where the owner typed nothing. */
function saved074(type, flags, over = {}) {
  const r = only(type, flags);
  const { format: _f, retry_wait_ms: _w, ...old } = { ...r, ...over };
  commitRules(() => [old], { status: "test", rule: r.id }, { fromNothing: true });
  return old;
}

test("a rule saved by v0.7.4 keeps running: typed caps bind, and the cooldown that kit put on a limit order does not", async () => {
  rmSync(runLogFile, { force: true });
  saved074("recurring", { ...SEND, schedule: "every 1h" }, { max_failures: 2 });
  const typed = fake({ real: FAILS });
  for (let i = 0; i < 4; i++) await tick(typed, T0 + i * HOUR);
  assert.deepEqual([typed.spent().length, rule().enabled], [2, false], "a 2 can only be the owner's");

  saved074("limit", { chain: "base", from: "USDC", to: "ETH", amount: "10", "max-price": "3000" }, { max_failures: 3, cooldown_ms: HOUR });
  const bound = fake({ dry: () => ({ exit: 3, doc: { refused: [{ rule: "price_bound" }] }, timedOut: false }) });
  for (let i = 0; i < 5; i++) await tick(bound, T0 + i * MIN);
  assert.equal(bound.calls.length, 5, "it looks for its price every time");

  const same = saved074("when", { do: "status", price: "ETH", above: "2000", repeat: true }, { max_failures: 3, cooldown_ms: HOUR });
  const kept = fake();
  for (let i = 0; i < 5; i++) await tick(kept, T0 + i * MIN);
  assert.equal(kept.calls.length, 1, "an hour here may be the owner's, so it stays");
  const { oldDefaults } = await import("../src/automation/rules.js");
  assert.deepEqual(oldDefaults(same).unsure, ["max-failures", "cooldown"]);
});

test("a stop-loss saved by v0.7.4 is not switched off by a few minutes of failures; three over hours still count", async () => {
  const DRY = { rpc: FAILS, approval: () => ({ exit: 0, doc: { dry_run: true, usd: 10, would_need_approval: true, confirm_reasons: [{ code: "price_impact", text: "flagged" }] }, timedOut: false }) };
  for (const [why, dry] of Object.entries(DRY)) {
    rmSync(runLogFile, { force: true });
    saved074("stop", { chain: "base", from: "ETH", to: "USDC", amount: "1", "trigger": "3000", "min-price": "2000" }, { max_failures: 3, cooldown_ms: HOUR });
    const io = fake({ price: 2500, dry });
    for (let i = 0; i < 6; i++) await tick(io, T0 + i * MIN);
    assert.ok(io.calls.length >= 6, `${why}: it tries at every look`);
    assert.equal(rule().enabled, true, `${why}: still on after six minutes`);
  }
  // The number itself still binds, at the pace it was set for.
  rmSync(runLogFile, { force: true });
  saved074("stop", { chain: "base", from: "ETH", to: "USDC", amount: "1", "trigger": "3000", "min-price": "2000" }, { max_failures: 3, cooldown_ms: HOUR });
  const io = fake({ price: 2500, dry: FAILS });
  for (let i = 0; i < 3; i++) await tick(io, T0 + 100 * HOUR + i * HOUR);
  assert.equal(rule().enabled, false);
});

const FLAG = { code: "price_impact", severity: "high", message: "the price impact is 9%", what_to_check: "try a smaller amount" };

test("a flagged run is skipped with the setting that lets it through, and its warnings are on the record", async () => {
  rmSync(runLogFile, { force: true });
  // As a swap or bridge dry run says it, and as a send does.
  const shapes = [{ confirm_reasons: [{ code: "price_impact", text: FLAG.message }], plan: { warnings: [FLAG] } }, { confirm_reasons: [{ code: "price_impact", text: FLAG.message }], warnings: [FLAG] }, { warnings: [FLAG] }];
  for (const doc of shapes) {
    const r = only("recurring", { ...SEND, schedule: "every 1h" });
    const io = fake({ dry: () => ({ exit: 0, doc: { dry_run: true, usd: 10, would_need_approval: true, ...doc }, timedOut: false }) });
    await tick(io, T0);
    const [run] = mine(r.id);
    assert.deepEqual([run.state, run.warnings, io.spent().length, rule().enabled], ["needs_approval", [FLAG], 0, true]);
    assert.match(run.message, /flagged/);
    assert.match(run.message, /sato-agent policy set --trade-warnings auto/);
    assert.doesNotMatch(run.message, /\[object Object\]/);
  }
});

test("a flagged run that needs no approval goes ahead, and its warnings are on the record", async () => {
  rmSync(runLogFile, { force: true });
  const r = only("recurring", { ...SEND, schedule: "every 1h" });
  const io = fake({ dry: () => ({ exit: 0, doc: { dry_run: true, usd: 10, would_need_approval: false, warnings: [FLAG] }, timedOut: false }) });
  await tick(io, T0);
  assert.equal(io.spent().length, 1);
  assert.deepEqual([mine(r.id)[0].state, mine(r.id)[0].warnings], ["ok", [FLAG]]);
});

test("a command that outlived its run-due holds back the rule's next run until it ends: two never overlap", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const ended = new Promise((resolve) => child.on("close", resolve));
  try {
    const r = only("recurring", { ...SEND, schedule: "every 1m" });
    const line = { id: `auto:${r.id}:2027-01-01T00:00:00.000Z`, rule: r.id, at: new Date(T0).toISOString(), state: "started", pid: child.pid };
    writeFileSync(runLogFile, `${JSON.stringify(line)}\n`);
    saveState(r.id, { cursor: T0 });
    const io = fake();
    await tick(io, T0 + MIN);
    assert.equal(io.calls.length, 0, "the earlier command is still at work");
    child.kill("SIGKILL");
    await ended;
    await tick(io, T0 + 2 * MIN);
    assert.equal(io.spent().length, 1);
    assert.equal(jobIdOf(io.spent()[0]), `auto:${r.id}:2027-01-01T00:02:00.000Z`, "a new time, never the interrupted one");
  } finally {
    child.kill("SIGKILL");
  }
});

// Last: the stop stays on in this folder.
test("when the kit is stopped nothing runs", async () => {
  only("recurring", { ...SEND, schedule: "every 1h" });
  setStop();
  const io = fake();
  const out = await tick(io, T0);
  assert.ok(out.stopped);
  assert.deepEqual([out.runs, io.calls.length], [[], 0]);
});

test("balance and change conditions: an unread value never fires, and the first look at changes only notes what is there", async () => {
  const { checkCondition } = await import("../src/automation/conditions.js");
  const now = Date.parse("2026-12-22T12:00:00Z");
  const reading = (doc, exit = 0) => ({ run: async () => ({ exit, doc, timedOut: false }) });
  const balance = { kind: "balance", chain: "base", asset: "USDC", side: "below", level: 10 };
  assert.equal((await checkCondition(balance, { io: reading({ base: { usdc: "4" } }), now })).met, true);
  assert.equal((await checkCondition(balance, { io: reading({ base: { usdc: "40" } }), now })).met, false);
  assert.equal((await checkCondition(balance, { io: reading({ base: { error: "down" } }), now })).met, null);
  assert.equal((await checkCondition(balance, { io: reading(null, 1), now })).met, null);

  const changes = { kind: "changes", slug: null };
  const first = await checkCondition(changes, { io: reading({ data: { added: [{ slug: "one" }] } }), now });
  assert.equal(first.met, false);
  const same = await checkCondition(changes, { io: reading({ data: { added: [{ slug: "one" }] } }), state: first.patch, now: now + 60_000 });
  assert.equal(same.met, false);
  const more = await checkCondition(changes, { io: reading({ data: { added: [{ slug: "one" }, { slug: "two" }] } }), state: same.patch, now: now + 120_000 });
  assert.deepEqual([more.met, more.observed], [true, 1]);
  assert.equal((await checkCondition(changes, { io: reading(null, 1), state: more.patch, now })).met, null);
});
