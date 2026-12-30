// Perps in the policy: one switch, every limit optional, every change is in force at once and a raise is logged as one, and the seal over policy.json covers the perps parts.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshHome } from "./helpers.js";

freshHome();
const { loadPolicy, perpPartsMissing, perpsEnabled, perpsOn, perpsRefusals, policyShapeProblems, raisesBetween, setPolicy } = await import("../src/policy.js");
const { initWallet } = await import("../src/wallet.js");
const { paths } = await import("../src/store.js");
const { read } = await import("../src/ledger.js");

const ALL = { perpMarkets: "BTC,ETH", perpMaxOrder: "100", perpMaxDay: "300", perpMaxLeverage: "3", perpMaxOrdersPerDay: "10" };
const rules = (p) => perpsRefusals(p).map((r) => r.rule);
const newHome = () => {
  process.env.SATO_AGENT_HOME = join(mkdtempSync(join(tmpdir(), "sato-agent-perps-")), "agent");
  initWallet();
};

test("perps are on unless the owner turned them off: with no policy, and with one that never mentioned them; every limit stays unset, and the file is unchanged", () => {
  newHome();
  assert.equal(loadPolicy(), null);
  assert.equal(perpsOn(null), true);
  assert.deepEqual(rules(null), []);
  setPolicy({ chains: "base", perTx: "10", perDay: "20" });
  const p = loadPolicy();
  assert.equal(perpsOn(p), true);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(paths.policy(), "utf8")), "perps_off"), false);
  assert.deepEqual(perpPartsMissing(p), ["--perp-markets", "--perp-max-order", "--perp-max-day", "--perp-max-leverage", "--perp-max-orders-per-day"]);
  assert.deepEqual(rules(p), []);
  // Off stays off, also through a later change of something else.
  setPolicy({ perps: "off" });
  setPolicy({ perTx: "5" });
  assert.deepEqual(rules(loadPolicy()), ["perps_not_enabled"]);
  // A value the kit cannot read is not taken for a choice: the policy is unreadable, and nothing is spent or opened under it.
  assert.deepEqual(policyShapeProblems({ ...loadPolicy(), perps_off: "yes" }), ["perps_off"]);
});

test("--perps on needs no limit; each limit is set or none on its own, and a value that is no limit at all is refused", () => {
  newHome();
  setPolicy({ chains: "base", perTx: "10", perDay: "20" });
  const alone = setPolicy({ perps: "on" });
  assert.deepEqual(alone.raises, [], "they were on already");
  assert.equal(perpsOn(loadPolicy()), true);
  assert.deepEqual(rules(loadPolicy()), []);
  assert.equal(perpPartsMissing(loadPolicy()).length, 5, "no limit was made up");
  // A bad value is refused and nothing of the change is written.
  const before = readFileSync(paths.policy(), "utf8");
  assert.throws(() => setPolicy({ ...ALL, perpMaxLeverage: "0" }), /--perp-max-leverage must be a whole number/);
  assert.throws(() => setPolicy({ ...ALL, perpMaxLeverage: "2.5" }), /--perp-max-leverage must be a whole number/);
  assert.throws(() => setPolicy({ ...ALL, perpMaxOrdersPerDay: "0" }), /--perp-max-orders-per-day must be a whole number/);
  assert.throws(() => setPolicy({ ...ALL, perpMarkets: "" }), /--perp-markets must be/);
  assert.throws(() => setPolicy({ ...ALL, perpMarkets: "BTC,xyz:TSLA" }), /--perp-markets must be/);
  assert.throws(() => setPolicy({ ...ALL, perpMaxOrder: "0" }), /positive USD amount/);
  assert.equal(readFileSync(paths.policy(), "utf8"), before);
  // The kit has no leverage cap of its own (Hyperliquid's own maximum is read per market), and "none" is every limit's choice.
  setPolicy({ ...ALL, perpMaxLeverage: "150" });
  assert.equal(loadPolicy().max_perp_leverage, 150);
  setPolicy({ perpMarkets: "any", perpMaxOrder: "none", perpMaxDay: "none", perpMaxLeverage: "none", perpMaxOrdersPerDay: "none" });
  const open = loadPolicy();
  for (const k of ["perp_markets", "max_perp_notional_per_order", "max_perp_notional_per_day", "max_perp_leverage", "max_perp_orders_per_day"]) assert.equal(open[k], null, k);
  assert.equal(perpsEnabled(open), true);
});

test("turning perps on with every limit is in force at once, also in a brand-new folder's first policy, and with no other limit set", () => {
  for (const other of [{ chains: "base", perTx: "10", perDay: "20" }, {}]) {
    newHome();
    const first = setPolicy({ ...other, perps: "on", ...ALL });
    assert.equal(first.first, true);
    // Perps were on already, and a limit set for the first time narrows: neither is a raise.
    assert.deepEqual(first.raises, []);
    const now = loadPolicy();
    assert.equal(perpsOn(now), true);
    assert.equal(now.max_usd_per_tx, other.perTx ? 10 : null);
    assert.deepEqual(rules(now), []);
    assert.equal(perpsEnabled(now), true);
    // Off, with the limits kept: refused, and the refusal names the command.
    setPolicy({ perps: "off" });
    assert.deepEqual(rules(loadPolicy()), ["perps_not_enabled"]);
    assert.match(perpsRefusals(loadPolicy())[0].message, /the owner turned perps off for this agent.*sato-agent perps enable/);
  }
});

test("each perps raise is in force at once and logged as a raise: a new market, a higher cap, none, a higher order count", () => {
  newHome();
  setPolicy({ chains: "base", perTx: "10", perDay: "20" });
  setPolicy({ perps: "on", ...ALL });
  assert.equal(perpsEnabled(loadPolicy()), true);
  const raise = (opts, line, field, value) => {
    const r = setPolicy(opts);
    assert.equal(r.raised, true);
    assert.deepEqual(r.raises, [line], JSON.stringify(opts));
    assert.deepEqual(loadPolicy()[field], value);
    const row = read().rows.at(-1);
    assert.deepEqual([row.kind, row.status, row.raises], ["policy", "raised", [line]]);
  };
  raise({ perpMarkets: "BTC,ETH,SOL" }, "perp_markets widened", "perp_markets", ["BTC", "ETH", "SOL"]);
  raise({ perpMaxOrder: "200" }, "max_perp_notional_per_order", "max_perp_notional_per_order", 200);
  raise({ perpMaxDay: "none" }, "max_perp_notional_per_day", "max_perp_notional_per_day", null);
  raise({ perpMaxLeverage: "5" }, "max_perp_leverage", "max_perp_leverage", 5);
  raise({ perpMaxOrdersPerDay: "none" }, "max_perp_orders_per_day", "max_perp_orders_per_day", null);
  raise({ perpMaxLeverage: "none" }, "max_perp_leverage", "max_perp_leverage", null);
  raise({ perpMarkets: "any" }, "perp_markets widened", "perp_markets", null);
});

test("a tightening is instant and is not a raise; perps off is instant", () => {
  newHome();
  setPolicy({ chains: "base", perTx: "10", perDay: "20" });
  setPolicy({ perps: "on", ...ALL });
  setPolicy({ perpMaxLeverage: "8" });
  const r = setPolicy({ perpMaxLeverage: "2", perpMarkets: "BTC", perpMaxOrder: "50", perpMaxDay: "100", perpMaxOrdersPerDay: "3" });
  assert.equal(r.raised, false);
  assert.deepEqual(r.raises, []);
  const p = loadPolicy();
  assert.equal(p.max_perp_leverage, 2);
  assert.deepEqual(p.perp_markets, ["BTC"]);
  assert.equal(p.max_perp_notional_per_order, 50);
  assert.equal(p.max_perp_notional_per_day, 100);
  assert.equal(p.max_perp_orders_per_day, 3);
  const off = setPolicy({ perps: "off" });
  assert.equal(off.raised, false);
  assert.equal(perpsOn(loadPolicy()), false);
  assert.deepEqual(rules(loadPolicy()), ["perps_not_enabled"]);
  // Back on is a raise again.
  assert.deepEqual(setPolicy({ perps: "on" }).raises, ["perps turned on"]);
  assert.equal(perpsOn(loadPolicy()), true);
});

test("raisesBetween: a limit never set is no limit, so setting one is no raise and removing or widening one is", () => {
  const base = { max_usd_per_tx: 1, max_usd_per_day: 1, allow_recipients: null, chains: ["base"] };
  assert.deepEqual(raisesBetween(base, { ...base, perps_off: true }), []);
  for (const [k, v] of [["max_perp_leverage", 2], ["max_perp_notional_per_order", 100], ["max_perp_notional_per_day", 500], ["max_perp_orders_per_day", 3], ["perp_markets", ["BTC"]]]) {
    assert.deepEqual(raisesBetween(base, { ...base, [k]: v }), [], `setting ${k}`);
    const line = k === "perp_markets" ? "perp_markets widened" : k;
    assert.deepEqual(raisesBetween({ ...base, [k]: v }, { ...base, [k]: null }), [line], `removing ${k}`);
    assert.deepEqual(raisesBetween({ ...base, [k]: v }, base), [line], `dropping ${k}`);
  }
  assert.deepEqual(raisesBetween({ ...base, perp_markets: ["BTC"] }, { ...base, perp_markets: [] }), []);
  assert.deepEqual(raisesBetween({ ...base, perp_markets: [] }, { ...base, perp_markets: ["BTC"] }), ["perp_markets widened"]);
  assert.deepEqual(policyShapeProblems({ ...base, max_perp_leverage: null, perp_markets: null }), []);
  assert.deepEqual(policyShapeProblems({ ...base, max_perp_leverage: "3" }), ["max_perp_leverage"]);
  assert.deepEqual(policyShapeProblems({ ...base, max_perp_leverage: 2.5 }), ["max_perp_leverage"]);
  assert.deepEqual(policyShapeProblems({ ...base, perp_markets: "BTC" }), ["perp_markets"]);
  assert.deepEqual(policyShapeProblems({ ...base, max_perp_notional_per_order: "100" }), ["max_perp_notional_per_order"]);
  assert.deepEqual(policyShapeProblems({ ...base, perps_off: "no" }), ["perps_off"]);
});

test("the seal covers the perps parts: a hand edit of any of them freezes (policy_tampered)", () => {
  for (const [field, value] of [["perps_off", false], ["max_perp_leverage", 50], ["perp_markets", ["BTC", "ETH", "DOGE"]], ["max_perp_notional_per_order", null], ["max_perp_orders_per_day", 9999]]) {
    newHome();
    setPolicy({ chains: "base", perTx: "10", perDay: "20" });
    setPolicy({ perps: "on", ...ALL });
    if (field === "perps_off") setPolicy({ perps: "off" }); // so the hand edit is the one that turns them on
    const file = paths.policy();
    const p = JSON.parse(readFileSync(file, "utf8"));
    p[field] = value;
    writeFileSync(file, JSON.stringify(p, null, 2) + "\n");
    assert.throws(() => loadPolicy(), (e) => e.refusals?.[0]?.rule === "policy_tampered", field);
  }
});

test("CLI: policy set takes the perps flags (a raise, announced), policy show lists perps, perps on mainnet (the default network) never reach the network from a test", async () => {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const { HL_MAINNET_ENABLED } = await import("../src/perps/signer.js");
  const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
  // SATO_AGENT_HL_TESTNET is unset, which means Hyperliquid mainnet: every fetch in the CLI is refused before it leaves and logged.
  const NO_NETWORK = new URL("./stubs/no-network.mjs", import.meta.url).href;
  const dir = mkdtempSync(join(tmpdir(), "sato-agent-perps-cli-"));
  const home = join(dir, "agent");
  const fetchLog = join(dir, "fetch.log");
  writeFileSync(fetchLog, "");
  const env = { ...process.env, SATO_AGENT_HOME: home, SATO_TEST_FETCH_LOG: fetchLog, SATO_AGENT_MCP_URL: "http://127.0.0.1:9/unreachable" };
  delete env.SATO_AGENT_HL_TESTNET;
  const run = (...args) => spawnSync(process.execPath, ["--import", NO_NETWORK, BIN, ...args], { env, encoding: "utf8", timeout: 60_000 });
  const tried = () => readFileSync(fetchLog, "utf8").split("\n").filter(Boolean);
  assert.equal(run("init").status, 0);
  assert.equal(run("policy", "set", "--chains", "base", "--per-tx", "10", "--per-day", "20").status, 0);
  const show0 = run("policy", "show");
  assert.match(show0.stdout, /perps: {11}on /, "perps are on, and the owner sees that they are there");
  const openFirst =run("perps", "open", "--market", "BTC", "--side", "buy", "--size", "0.001", "--leverage", "2");
  const bad = run("policy", "set", "--perps", "on", "--perp-max-leverage", "0");
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /--perp-max-leverage must be a whole number/);
  assert.equal(run("policy", "show").stdout, show0.stdout, "the refused change changed nothing");
  assert.equal(run("policy", "set", "--perps", "off").status, 0);
  const openWhileOff = run("perps", "open", "--market", "BTC", "--side", "buy", "--size", "0.001", "--leverage", "2");
  const set = run("policy", "set", "--perps", "on", "--perp-markets", "BTC,ETH", "--perp-max-order", "100", "--perp-max-day", "none", "--perp-max-leverage", "3", "--perp-max-orders-per-day", "10", "--json");
  assert.equal(set.status, 0, set.stderr);
  const j = JSON.parse(set.stdout);
  assert.equal(j.raised, true);
  assert.ok(j.raises.includes("perps turned on"), j.raises.join());
  assert.match(run("policy", "show").stdout, /perps: {11}on /);
  assert.deepEqual(tried(), [], "init and policy reach no network");
  const en = run("perps", "enable", "--key-days", "30");
  const open = run("perps", "open", "--market", "BTC", "--side", "buy", "--size", "0.001", "--leverage", "2");
  if (HL_MAINNET_ENABLED) {
    // enable: step 1 asks the owner for the MAINNET jurisdiction confirmation (exit 5) before anything is read.
    assert.equal(en.status, 5, en.stderr);
    assert.match(en.stdout + en.stderr, /Perps on Hyperliquid mainnet: the owner's confirmation, Sato Hub's builder fee/);
    // open: perps are on but `perps enable` was never finished, so it stops on this computer (exit 3) before any read.
    assert.equal(open.status, 3, open.stderr);
    assert.match(open.stderr, /jurisdiction_not_confirmed/);
    assert.equal(openWhileOff.status, 3, openWhileOff.stderr);
    assert.match(openWhileOff.stderr, /perps_not_enabled/);
    // A first order in a folder that never ran the setup: one message says everything that is left and the one command for it.
    assert.equal(openFirst.status, 3, openFirst.stderr);
    for (const part of [/Restricted Person/, /builder fee \(0\.05%\)/, /trading key/, /`sato-agent perps enable`/, /funds in the Hyperliquid account of 0x[0-9a-fA-F]{40}/]) assert.match(openFirst.stderr, part);
    assert.equal(openFirst.stderr.match(/sato-agent perps enable/g).length, 1);
    assert.deepEqual(tried(), [], "enable and open stop before any request");
    const close = run("perps", "close-all");
    // close-all: never stopped by the limits, and needs no price band chosen. It goes on to read Hyperliquid mainnet: the stub
    // refuses the read, and nothing is signed or sent.
    assert.equal(close.status, 1, close.stderr);
    assert.match(close.stderr, /could not be read.*Nothing was sent/);
    assert.ok(tried().length > 0 && tried().every((u) => u === "https://api.hyperliquid.xyz/info"), tried().join(", "));
    const banded = run("perps", "close-all", "--slippage-bps", "50");
    assert.equal(banded.status, 1, banded.stderr);
    assert.match(banded.stderr, /could not be read.*Nothing was sent/);
    assert.ok(tried().length > 0 && tried().every((u) => u === "https://api.hyperliquid.xyz/info"), tried().join(", "));
  } else {
    // Slice 5: `perps open` exists; on mainnet it is refused before anything is read (close too).
    for (const r of [en, open, run("perps", "close-all")]) {
      assert.equal(r.status, 3);
      assert.match(r.stderr, /hl_mainnet_disabled/);
    }
    assert.deepEqual(tried(), []);
  }
  // Unknown subcommands are usage.
  assert.equal(run("perps", "trade").status, 2);
  assert.match(run("help").stdout, /perps enable \[--key-days <1-180>\]/);
});
