// Shadow mode: reserve() in the ledger decides as it always did; the authority's answer is only written beside it.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { freshHome, raisesInForce, writeOldPolicy } from "./helpers.js";
import { record, reserve } from "../src/ledger.js";
import { loadPolicy, setPolicy } from "../src/policy.js";
import { setStop } from "../src/stop.js";
import { doctorLines, doctorReport } from "../src/doctor.js";
import { paths } from "../src/store.js";
import { shadowFile, shadowReserve } from "../src/authority/shadow.js";
import { journalDir } from "../src/authority/journal.js";

const set = raisesInForce(setPolicy);
const FRIEND = `0x${"a1".repeat(20)}`;
const SHOP = `0x${"b2".repeat(20)}`;
const log = () => (fs.existsSync(shadowFile()) ? fs.readFileSync(shadowFile(), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const outcome = async (spend, also) => {
  try {
    await reserve(loadPolicy(), spend, also);
    return "allow";
  } catch (err) {
    if (err.name !== "Error" || !err.refusals) throw err;
    return err.refusals.map((r) => r.rule).join(",");
  }
};
const send = (usd, more = {}) => ({ kind: "send", chain: "base", asset: "USDC", usd, to: FRIEND, ...more });

function setup(opts = {}, mode = "shadow") {
  freshHome();
  if (mode) process.env.SATO_AGENT_AUTHORITY = mode;
  else delete process.env.SATO_AGENT_AUTHORITY;
  set({ perTx: "10", perDay: "25", chains: "base,solana", ...opts });
}

test.after(() => delete process.env.SATO_AGENT_AUTHORITY);

test("off by default: no comparison is written, and doctor says so", async () => {
  setup({}, null);
  assert.equal(await outcome(send(1)), "allow");
  assert.deepEqual(log(), []);
  assert.equal(doctorReport().authority, "off");
  assert.match(doctorLines(doctorReport()).join("\n"), /authority: +off/);
});

test("send, pay and swap: both decide the same, allowed and refused", async () => {
  setup({ allowRecipients: [FRIEND, SHOP], swaps: "on", swapSlippageBps: "100", maxTradesPerDay: "2" });
  const x402 = (usd, to = SHOP) => ({ kind: "x402", chain: "base", asset: "USDC", usd, to, url: "https://api.example/x" });
  const swap = (usd, slippage_bps = 50) => ({ kind: "swap", chain: "base", usd, to: "0xrouter", venue: "relay", asset_in: "USDC", asset_out: "WETH", slippage_bps });
  const cases = [send(9), send(11), send(1, { to: `0x${"c3".repeat(20)}` }), send(1, { chain: "polygon" }), x402(2), x402(2, `0x${"d4".repeat(20)}`), swap(5), swap(5, 500), swap(5), swap(1), x402(3), send(2), send(0.000001)];
  const old = [];
  for (const spend of cases) old.push((await outcome(spend)) === "allow" ? "allow" : "refuse");
  const lines = log();
  assert.equal(lines.length, cases.length);
  assert.deepEqual(lines.map((l) => l.old_decision), old);
  assert.ok(old.includes("allow") && old.includes("refuse"));
  assert.deepEqual(lines.filter((l) => !l.agree), []);
  assert.deepEqual([...new Set(lines.map((l) => l.point))].sort(), ["pay", "send", "swap"]);
  assert.ok(!fs.existsSync(journalDir()), "shadow mode reserves nothing of its own");
  assert.equal(fs.statSync(shadowFile()).mode & 0o777, 0o600);
  assert.match(doctorLines(doctorReport()).join("\n"), /authority: +shadow/);
});

test("the stop, the pause, a module not chosen, no limits and a frozen folder agree", async () => {
  setup();
  setStop();
  assert.match(await outcome(send(1)), /kit_stopped/);
  setup({ modules: "research" });
  assert.notEqual(await outcome(send(1)), "allow");
  freshHome();
  assert.equal(await outcome(send(1)), "limits_not_set");
  assert.equal(log().at(-1).agree, true);
  setup();
  const edited = fs.readFileSync(paths.policy(), "utf8").replace(/("max_usd_per_day":\s*)25/, "$19999");
  assert.match(edited, /9999/);
  const planned = loadPolicy(); // read before the edit, as a command that was already running would have
  fs.writeFileSync(paths.policy(), edited);
  await assert.rejects(reserve(planned, send(1)), /REFUSED/);
  assert.deepEqual([log().at(-1).old_decision, log().at(-1).agree], ["refuse", true]);
  setup();
  writeOldPolicy({ max_usd_per_tx: 10, max_usd_per_day: 25, allow_recipients: null, approval: "auto" });
  assert.equal((await outcome(send(1))) === "allow", log().at(-1).new_decision === "allow", "a v0.1 policy with no chains field");
});

test("a repeat of a paid request is the ledger's own rule: written down, not compared", async () => {
  setup();
  assert.equal(await outcome({ ...send(1), kind: "x402" }, () => [{ rule: "payment_already_made", message: "x" }]), "payment_already_made");
  assert.deepEqual([log()[0].repeated_rules, log()[0].agree], [["payment_already_made"], true]);
});

test("the two differences: an old unresolved spend, and an asset with no price", async () => {
  setup();
  // $20 sent 25 hours ago and never confirmed: the ledger counts it as nothing now, the authority still holds it.
  record({ id: "stuck", ts: new Date(Date.now() - 25 * 3_600_000).toISOString(), status: "submitted", ...send(20) });
  assert.equal(await outcome(send(10)), "allow");
  assert.deepEqual([log()[0].new_decision, log()[0].new_rules, log()[0].agree], ["refuse", ["max_usd_per_day"], false]);
  setup();
  // A token with no price passes the ledger's dollar limits at $0 (the owner's yes is asked for before this point, in the command).
  assert.equal(await outcome(send(null, { asset: "MEME", asset_address: "0xmeme", unpriced: true })), "allow");
  assert.deepEqual([log()[0].new_rules, log()[0].agree, log()[0].usd], [["no_price"], false, null]);
});

test("a fault in shadow mode never reaches the spend", async () => {
  setup();
  fs.mkdirSync(shadowFile()); // the log cannot be written
  assert.equal(await outcome(send(1)), "allow");
  assert.equal(await outcome(send(100)), "max_usd_per_tx,max_usd_per_day");
  fs.rmdirSync(shadowFile());
  // The authority itself failing: nothing is thrown, and the line says the comparison could not be made.
  const line = shadowReserve({ spend: send(1), rows: 5, refusals: [], now: Date.now() });
  assert.deepEqual([line.new_decision, line.agree, line.error], [null, null, "TypeError"]);
  assert.equal(shadowReserve(null), null);
});
