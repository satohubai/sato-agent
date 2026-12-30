// The rule these tests hold: nothing limits or delays a spend unless the owner set it. A folder whose files do not match its seal is
// still frozen until `repair`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { freshHome, writeOldPolicy } from "./helpers.js";

const { setPolicy, loadPolicy, evaluate, limitHelp, CHAINS, OWNER_LIMITS } = await import("../src/policy.js");
const { carriedLimitLines } = await import("../src/cli/policy-text.js");
const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const { assertEstimateUnderCap } = await import("../src/gas.js");
const { initWallet } = await import("../src/wallet.js");
const { record, reserve, spentLast24h, entries } = await import("../src/ledger.js");

const DEAD = "0x000000000000000000000000000000000000dEaD";
const OTHER = "0x1111111111111111111111111111111111111111";
const DAY = 24 * 60 * 60 * 1000;
const HUGE = 5_000_000;
const file = (name) => join(process.env.SATO_AGENT_HOME, name);
const nothingSpent = { usd: 0, unreadable: [] };
const send = (usd = 1, more = {}) => ({ kind: "send", chain: "base", usd, to: DEAD, ...more });
const swap = (usd = 1, more = {}) => ({ kind: "swap", chain: "base", usd, ...more });
const bridge = (usd = 1) => ({ kind: "bridge", chain: "base", usd });
const rules = (refusals) => refusals.map((r) => r.rule);
const agent = (limits) => {
  freshHome();
  initWallet();
  if (limits) setPolicy(limits);
};

test("a fresh folder with no policy: a $5,000,000 send, swap or bridge is allowed on every chain, and can be reserved", async () => {
  agent();
  assert.equal(loadPolicy(), null);
  for (const chain of CHAINS) assert.deepEqual(evaluate(loadPolicy(), send(HUGE, { chain }), spentLast24h()), [], chain);
  assert.deepEqual(evaluate(loadPolicy(), swap(HUGE, { slippage_bps: 5000 }), { ...nothingSpent, usd: HUGE, swaps: 1000 }), []);
  assert.deepEqual(evaluate(loadPolicy(), bridge(HUGE), spentLast24h()), []);
  await reserve(loadPolicy(), send(HUGE));
  assert.equal(spentLast24h().usd, HUGE);
  await reserve(loadPolicy(), send(HUGE));
});

test("with no policy, a folder that does not match its seal is still frozen", async () => {
  agent();
  await reserve(loadPolicy(), send(1));
  fs.appendFileSync(file("ledger.jsonl"), '{"id":"x","kind":"check","status":"skipped"}\n');
  assert.deepEqual(rules(evaluate(null, send(1), spentLast24h())), ["ledger_tampered"]);
  await assert.rejects(async () => reserve(loadPolicy(), send(1)), (e) => e.refusals?.[0]?.rule === "ledger_tampered");
});

// A value for each limit, as the owner types it, in place of the <...> in its "change" command.
const VALUES = {
  max_usd_per_tx: "5", max_usd_per_day: "20", allow_recipients: DEAD, chains: "base,solana", modules: "payments,trading", unit_caps: `base:${OTHER}:10:50`,
  max_gas_usd_per_tx: "2", max_slippage_bps: "100", max_trades_per_day: "3", perp_markets: "BTC,ETH", max_perp_notional_per_order: "100", max_perp_notional_per_day: "300",
  max_perp_leverage: "3", max_perp_orders_per_day: "10",
};

test("every limit's two commands work as printed: the first sets it, the second takes it away, and a carried-over limit is named until then", () => {
  agent();
  const cli = (command) => {
    const [bin, ...args] = command.split(" ");
    assert.equal(bin, "sato-agent");
    const r = spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", env: { ...process.env, SATO_AGENT_KEYSTORE: "file", SATO_AGENT_MCP_URL: "http://127.0.0.1:9/" } });
    assert.equal(r.status, 0, `${command}\n${r.stderr}`);
  };
  assert.deepEqual(carriedLimitLines(null), []);
  assert.deepEqual(OWNER_LIMITS.map((l) => l.field).sort(), Object.keys(VALUES).sort());
  for (const { field, change, remove } of OWNER_LIMITS) {
    cli(change.replace(/ <.*$/, ` ${VALUES[field]}`));
    assert.notEqual(loadPolicy()[field] ?? null, null, field);
    const lines = carriedLimitLines(loadPolicy());
    assert.equal(lines.length, 1, `${field}: ${lines.join(" | ")}`);
    assert.ok(lines[0].endsWith(`. To remove it: \`${remove}\``), lines[0]);
    assert.ok(limitHelp(field).includes(`\`${change}\``) && limitHelp(field).includes(`\`${remove}\``) && /owner set this limit/.test(limitHelp(field)));
    cli(remove);
    assert.deepEqual(carriedLimitLines(loadPolicy()), [], `${field} is gone`);
  }
});

test("limits carried over from an older version: one line each with the number, a limit that was still waiting included; what cannot be read is left out", () => {
  const old = { max_usd_per_tx: 25, max_usd_per_day: 100, max_slippage_bps: 200, chains: null, allow_recipients: null, perps_off: true, check_gate: "no" };
  const before = structuredClone(old);
  const lines = carriedLimitLines(old);
  assert.deepEqual(lines, [
    "$25 per transaction. To remove it: `sato-agent policy set --per-tx none`",
    "$100 per 24 hours. To remove it: `sato-agent policy set --per-day none`",
    "200 bps of slippage, on swaps and perp orders. To remove it: `sato-agent policy set --swap-slippage-bps none`",
    "perps are off. To remove it: `sato-agent policy set --perps on`",
    "a Sato Hub check can stop a spend. To remove it: `sato-agent policy set --check-gate off`",
  ]);
  assert.deepEqual(old, before, "nothing is changed");
  assert.deepEqual(carriedLimitLines({ max_usd_per_tx: null, chains: null, perps_off: false }), []);
  assert.deepEqual(carriedLimitLines({ max_usd_per_tx: "25" }), []);
});

// Each row: what the owner sets (alone), a spend inside it, a spend over it, what was spent before, the rule, and the command named.
const ONE_LIMIT = [
  [{ perTx: "5" }, send(5), send(6), nothingSpent, "max_usd_per_tx", "--per-tx"],
  [{ perDay: "5" }, send(5), send(6), nothingSpent, "max_usd_per_day", "--per-day"],
  [{ chains: "base" }, send(HUGE), send(HUGE, { chain: "solana" }), nothingSpent, "chain_not_allowed", "--chains"],
  [{ allowRecipients: [DEAD] }, send(HUGE), send(HUGE, { to: OTHER }), nothingSpent, "allow_recipients", "--allow"],
  [{ swapSlippageBps: "100" }, swap(HUGE, { slippage_bps: 100 }), swap(HUGE, { slippage_bps: 101 }), nothingSpent, "max_slippage_bps", "--swap-slippage-bps"],
  [{ swaps: "off" }, send(HUGE), swap(1), nothingSpent, "swaps_not_enabled", "--swaps on"],
  [{ bridges: "off" }, swap(HUGE), bridge(1), nothingSpent, "bridges_not_enabled", "--bridges on"],
];

for (const [limit, inside, over, spent, rule, flag] of ONE_LIMIT) {
  test(`${rule} binds only when set, alone, and its refusal names the command that changes it`, () => {
    agent();
    assert.deepEqual(evaluate(loadPolicy(), over, spent), [], "not set, not refused");
    setPolicy(limit);
    assert.deepEqual(evaluate(loadPolicy(), inside, spent), [], "inside it");
    const refused = evaluate(loadPolicy(), over, spent);
    assert.deepEqual(rules(refused), [rule]);
    assert.ok(refused[0].message.includes("`sato-agent policy set " + flag), refused[0].message);
  });
}

test("max_trades_per_day binds only when set, alone, and its refusal names the command that changes it", () => {
  agent();
  const one = { ...nothingSpent, swaps: 1, recent_swaps: [] };
  assert.deepEqual(evaluate(loadPolicy(), swap(1), one), []);
  setPolicy({ maxTradesPerDay: "1" });
  assert.deepEqual(evaluate(loadPolicy(), swap(HUGE), nothingSpent), []);
  assert.deepEqual(evaluate(loadPolicy(), send(HUGE), one), [], "it counts swaps only");
  const refused = evaluate(loadPolicy(), swap(1), one);
  assert.deepEqual(rules(refused), ["max_trades_per_day"]);
  assert.ok(refused[0].message.includes("`sato-agent policy set --max-trades-per-day"), refused[0].message);
});

test("the network fee cap binds only when set, alone, and the over-the-cap refusal names the command that changes it", () => {
  agent();
  const estimate = { usd: 2, native: "0.001", symbol: "ETH" };
  assertEstimateUnderCap(estimate, "base", loadPolicy());
  setPolicy({ maxGasUsdPerTx: "1" });
  assert.deepEqual(evaluate(loadPolicy(), send(HUGE), nothingSpent), []);
  assert.throws(
    () => assertEstimateUnderCap(estimate, "base", loadPolicy()),
    (e) => e.refusals[0].rule === "max_gas_usd_per_tx" && e.refusals[0].message.includes("`sato-agent policy set --max-gas-usd-per-tx"),
  );
});

test("a zero or empty limit refuses everything it covers", () => {
  const tiny = 0.000001;
  const at = (policy, spend, spent = nothingSpent) => rules(evaluate(policy, spend, spent));
  for (const spend of [send(tiny), swap(tiny), bridge(tiny)]) {
    assert.deepEqual(at({ max_usd_per_tx: 0 }, spend), ["max_usd_per_tx"], spend.kind);
    assert.deepEqual(at({ max_usd_per_day: 0 }, spend), ["max_usd_per_day"], spend.kind);
  }
  for (const chain of CHAINS) assert.deepEqual(at({ chains: [] }, send(1, { chain })), ["chain_not_allowed"], chain);
  assert.deepEqual(at({ allow_recipients: [] }, send(1)), ["allow_recipients"]);
  assert.deepEqual(at({ max_trades_per_day: 0 }, swap(1), { ...nothingSpent, swaps: 0, recent_swaps: [] }), ["max_trades_per_day"]);
  assert.deepEqual(at({ max_slippage_bps: 0 }, swap(1, { slippage_bps: 1 })), ["max_slippage_bps"]);
});

test("a raise binds at once and is logged; removing a limit works at once", () => {
  agent({ chains: "base", perTx: "5", perDay: "20" });
  assert.deepEqual(rules(evaluate(loadPolicy(), send(30), nothingSpent)), ["max_usd_per_tx", "max_usd_per_day"]);
  const up = setPolicy({ perTx: "50", perDay: "100" });
  assert.equal(up.raised, true);
  assert.deepEqual(evaluate(loadPolicy(), send(30), nothingSpent), []);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(file("policy.json"), "utf8")), "pending"), false);
  const row = entries().filter((r) => r.kind === "policy").at(-1);
  assert.deepEqual([row.status, row.raises, row.to.max_usd_per_tx], ["raised", up.raises, 50]);
  const gone = setPolicy({ perTx: "none", perDay: "none", chains: "all" });
  assert.equal(gone.raised, true);
  assert.deepEqual(evaluate(loadPolicy(), send(HUGE, { chain: "solana" }), nothingSpent), []);
  assert.equal(entries().filter((r) => r.kind === "policy").at(-1).status, "raised");
});

const waitingRaise = (policy) => {
  const now = Date.now();
  const entry = { values: { max_usd_per_tx: 40 }, requested_at: new Date(now).toISOString(), effective_at: new Date(now + DAY).toISOString() };
  return { ...policy, pending: { per_tx: entry } };
};
const pauseLine = () => ({ kind: "integrity", status: "repaired", paused_until: new Date(Date.now() + DAY).toISOString() });
const neitherWaits = async () => {
  assert.equal(loadPolicy().max_usd_per_tx, 40, "the raise is in force");
  assert.equal(Object.hasOwn(loadPolicy(), "pending"), false);
  assert.deepEqual(evaluate(loadPolicy(), send(30), spentLast24h()), [], "and nothing is paused");
  await reserve(loadPolicy(), send(30));
};

test("a sealed folder from an older version, with a raise waiting and a pause in force, has neither", async () => {
  agent({ chains: "base", perTx: "5", perDay: "100" });
  writeOldPolicy(waitingRaise(JSON.parse(fs.readFileSync(file("policy.json"), "utf8"))));
  record(pauseLine());
  await neitherWaits();
});

// The versions before the seal wrote no pause: sealing such a folder was what started one. So this folder has only the waiting raise.
test("a folder from before the seal, with a raise waiting, upgrades with no wait and no pause", async () => {
  agent({ chains: "base", perTx: "5", perDay: "100" });
  const home = process.env.SATO_AGENT_HOME;
  const wallet = JSON.parse(fs.readFileSync(file("wallet.json"), "utf8"));
  const older = waitingRaise(JSON.parse(fs.readFileSync(file("policy.json"), "utf8")));
  for (const f of fs.readdirSync(home)) fs.rmSync(join(home, f), { recursive: true, force: true });
  fs.writeFileSync(file("wallet.json"), JSON.stringify({ ...wallet, version: 1 }));
  // As those versions wrote it, so it matches the ledger's last policy line.
  fs.writeFileSync(file("policy.json"), JSON.stringify(older, null, 2) + "\n");
  const ts = new Date().toISOString();
  fs.writeFileSync(file("ledger.jsonl"), JSON.stringify({ id: "p", ts, kind: "policy", to: older }) + "\n");
  await neitherWaits();
});
