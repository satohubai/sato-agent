// Perps limits in the policy (slice 4): no defaults, turning perps on and every raise wait 24 hours, a tightening is instant, and
// the seal over policy.json covers the perps parts.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshHome } from "./helpers.js";

freshHome();
const { RAISE_DELAY_MS, fold, loadPolicy, perpPartsMissing, perpsEnabled, perpsOn, perpsRefusals, policyShapeProblems, raisesBetween, setPolicy } = await import("../src/policy.js");
const { initWallet } = await import("../src/wallet.js");
const { paths } = await import("../src/store.js");

const DAY = RAISE_DELAY_MS + 1000;
const ALL = { perpMarkets: "BTC,ETH", perpMaxOrder: "100", perpMaxDay: "300", perpMaxLeverage: "3", perpMaxOrdersPerDay: "10" };
const rules = (p, o) => perpsRefusals(p, o).map((r) => r.rule);
const newHome = () => {
  process.env.SATO_AGENT_HOME = join(mkdtempSync(join(tmpdir(), "sato-agent-perps-")), "agent");
  initWallet();
};

test("no defaults: a policy that never chose perps has them off and every part unset, and is unchanged on disk", () => {
  newHome();
  setPolicy({ chains: "base", perTx: "10", perDay: "20" });
  const p = loadPolicy();
  assert.equal(perpsOn(p), false);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(paths.policy(), "utf8")), "perps_off"), false);
  assert.deepEqual(perpPartsMissing(p), ["--perp-markets", "--perp-max-order", "--perp-max-day", "--perp-max-leverage", "--perp-max-orders-per-day"]);
  assert.deepEqual(rules(p), ["perps_not_enabled", "perp_limits_not_set"]);
  assert.deepEqual(rules(null), ["perps_not_enabled", "perp_limits_not_set"]);
});

test("--perps on is refused until every perps part is chosen; leverage can never be none; the USD caps and the order count can", () => {
  newHome();
  setPolicy({ chains: "base", perTx: "10", perDay: "20" });
  assert.throws(() => setPolicy({ perps: "on" }), /needs every perps limit set first.*--perp-markets --perp-max-order --perp-max-day --perp-max-leverage --perp-max-orders-per-day/);
  for (const drop of Object.keys(ALL)) {
    const some = { ...ALL };
    delete some[drop];
    assert.throws(() => setPolicy({ perps: "on", ...some }), /needs every perps limit set first/, `missing ${drop}`);
  }
  assert.throws(() => setPolicy({ ...ALL, perpMaxLeverage: "none" }), /can never be "none"/);
  assert.throws(() => setPolicy({ ...ALL, perpMaxLeverage: "0" }), /whole number from 1 to 100/);
  assert.throws(() => setPolicy({ ...ALL, perpMaxLeverage: "2.5" }), /whole number from 1 to 100/);
  assert.throws(() => setPolicy({ ...ALL, perpMarkets: "" }), /--perp-markets must be/);
  assert.throws(() => setPolicy({ ...ALL, perpMarkets: "BTC,xyz:TSLA" }), /--perp-markets must be/);
  assert.throws(() => setPolicy({ ...ALL, perpMaxOrder: "0" }), /positive USD amount/);
  // "none" for both USD caps and the order count is the owner's explicit choice.
  const r = setPolicy({ perps: "on", ...ALL, perpMaxOrder: "none", perpMaxDay: "none", perpMaxOrdersPerDay: "none" });
  assert.equal(r.raised, true);
  const asked = fold(loadPolicy(), Date.now() + DAY);
  assert.equal(asked.max_perp_notional_per_order, null);
  assert.equal(asked.max_perp_notional_per_day, null);
  assert.equal(asked.max_perp_orders_per_day, null);
  assert.equal(perpsEnabled(asked), true);
});

test("turning perps on waits 24 hours, also in a brand-new folder's first policy; setup may run while it waits", () => {
  newHome();
  const first = setPolicy({ chains: "base", perTx: "10", perDay: "20", perps: "on", ...ALL });
  assert.equal(first.first, true);
  assert.deepEqual(first.queued.map((q) => q.part).sort(), ["perp_day", "perp_leverage", "perp_markets", "perp_order", "perp_orders", "perps"]);
  const now = loadPolicy();
  assert.equal(perpsOn(now), false);
  assert.equal(now.max_usd_per_tx, 10); // the rest of a first policy takes effect at once
  assert.deepEqual(rules(now), ["perps_not_enabled", "perp_limits_not_set"]);
  assert.match(perpsRefusals(now)[0].message, /takes effect at/);
  // What the owner ASKED for is complete (perps enable reads this), and in force once the day has passed.
  assert.deepEqual(rules(now, { requested: true }), []);
  assert.deepEqual(rules(now, { now: Date.now() + DAY }), []);
  assert.equal(perpsEnabled(fold(now, Date.now() + DAY)), true);
});

test("each perps raise waits 24 hours: on, a new market, a higher cap, none, a higher order count", () => {
  newHome();
  setPolicy({ chains: "base", perTx: "10", perDay: "20" });
  setPolicy({ perps: "on", ...ALL });
  const later = Date.now() + DAY;
  // One day later, all in force.
  assert.equal(perpsEnabled(loadPolicy({ now: later })), true);
  const raise = (opts, part, field, value) => {
    const r = setPolicy(opts, { now: later });
    assert.deepEqual(r.queued.map((q) => q.part), [part], JSON.stringify(opts));
    const inForce = loadPolicy({ now: later + 1 });
    assert.notDeepEqual(inForce[field], value, `${field} must not be in force yet`);
    assert.deepEqual(loadPolicy({ now: later + DAY })[field], value);
  };
  raise({ perpMarkets: "BTC,ETH,SOL" }, "perp_markets", "perp_markets", ["BTC", "ETH", "SOL"]);
  raise({ perpMaxOrder: "200" }, "perp_order", "max_perp_notional_per_order", 200);
  raise({ perpMaxDay: "none" }, "perp_day", "max_perp_notional_per_day", null);
  raise({ perpMaxLeverage: "5" }, "perp_leverage", "max_perp_leverage", 5);
  raise({ perpMaxOrdersPerDay: "none" }, "perp_orders", "max_perp_orders_per_day", null);
  // A new market waits, but the markets already allowed stay allowed while it does.
  assert.deepEqual(loadPolicy({ now: later + 1 }).perp_markets, ["BTC", "ETH"]);
});

test("a tightening is instant and drops a waiting raise of the same part; perps off is instant", () => {
  newHome();
  setPolicy({ chains: "base", perTx: "10", perDay: "20" });
  setPolicy({ perps: "on", ...ALL });
  const t = Date.now() + DAY;
  setPolicy({ perpMaxLeverage: "8" }, { now: t }); // a raise, waiting
  const r = setPolicy({ perpMaxLeverage: "2", perpMarkets: "BTC", perpMaxOrder: "50", perpMaxDay: "100", perpMaxOrdersPerDay: "3" }, { now: t });
  assert.equal(r.raised, false);
  assert.deepEqual(r.queued, []);
  const p = loadPolicy({ now: t });
  assert.equal(p.max_perp_leverage, 2);
  assert.deepEqual(p.perp_markets, ["BTC"]);
  assert.equal(p.max_perp_notional_per_order, 50);
  assert.equal(p.max_perp_notional_per_day, 100);
  assert.equal(p.max_perp_orders_per_day, 3);
  assert.equal(p.pending?.perp_leverage, undefined);
  const off = setPolicy({ perps: "off" }, { now: t });
  assert.equal(off.raised, false);
  assert.equal(perpsOn(loadPolicy({ now: t })), false);
  assert.deepEqual(rules(loadPolicy({ now: t }), { now: t }), ["perps_not_enabled"]);
  // Back on is a raise again.
  assert.deepEqual(setPolicy({ perps: "on" }, { now: t }).queued.map((q) => q.part), ["perps"]);
});

test("raisesBetween: never set reads as nothing allowed; none is above any number; leverage never none", () => {
  const base = { max_usd_per_tx: 1, max_usd_per_day: 1, allow_recipients: null, chains: ["base"] };
  assert.deepEqual(raisesBetween(base, { ...base, perps_off: true }), []);
  assert.deepEqual(raisesBetween(base, { ...base, max_perp_leverage: 2 }), ["max_perp_leverage"]);
  assert.deepEqual(raisesBetween({ ...base, max_perp_notional_per_day: 500 }, { ...base, max_perp_notional_per_day: null }), ["max_perp_notional_per_day"]);
  assert.deepEqual(raisesBetween({ ...base, max_perp_notional_per_day: null }, { ...base, max_perp_notional_per_day: 500 }), []);
  assert.deepEqual(raisesBetween({ ...base, perp_markets: ["BTC"] }, { ...base, perp_markets: [] }), []);
  assert.deepEqual(policyShapeProblems({ ...base, max_perp_leverage: null }), ["max_perp_leverage"]);
  assert.deepEqual(policyShapeProblems({ ...base, perp_markets: "BTC" }), ["perp_markets"]);
  assert.deepEqual(policyShapeProblems({ ...base, max_perp_notional_per_order: "100" }), ["max_perp_notional_per_order"]);
  assert.deepEqual(policyShapeProblems({ ...base, perps_off: "no" }), ["perps_off"]);
});

test("the seal covers the perps parts: a hand edit of any of them freezes (policy_tampered)", () => {
  for (const [field, value] of [["perps_off", false], ["max_perp_leverage", 50], ["perp_markets", ["BTC", "ETH", "DOGE"]], ["max_perp_notional_per_order", null], ["max_perp_orders_per_day", 9999]]) {
    newHome();
    setPolicy({ chains: "base", perTx: "10", perDay: "20" });
    setPolicy({ perps: "on", ...ALL });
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
  assert.doesNotMatch(show0.stdout, /perps/, "an agent that never chose perps hears nothing of them");
  const bad = run("policy", "set", "--perps", "on");
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /needs every perps limit set first/);
  const set = run("policy", "set", "--perps", "on", "--perp-markets", "BTC,ETH", "--perp-max-order", "100", "--perp-max-day", "none", "--perp-max-leverage", "3", "--perp-max-orders-per-day", "10", "--json");
  assert.equal(set.status, 0, set.stderr);
  const j = JSON.parse(set.stdout);
  assert.deepEqual(j.queued.map((q) => q.part).sort(), ["perp_day", "perp_leverage", "perp_markets", "perp_order", "perp_orders", "perps"]);
  assert.match(j.announce, /perps: off → on/);
  assert.match(run("policy", "show").stdout, /perps: {11}off \(Hyperliquid/);
  assert.deepEqual(tried(), [], "init and policy reach no network");
  const en = run("perps", "enable", "--key-days", "30");
  const open = run("perps", "open", "--market", "BTC", "--side", "buy", "--size", "0.001", "--leverage", "2");
  const close = run("perps", "close-all");
  if (HL_MAINNET_ENABLED) {
    // enable: step 1 asks the owner for the MAINNET jurisdiction confirmation (exit 5) before anything is read.
    assert.equal(en.status, 5, en.stderr);
    assert.match(en.stdout + en.stderr, /Perps on Hyperliquid mainnet, step 1 of 3/);
    // open: the perps limits are still waiting their 24 hours, so it stops on this computer (exit 3) before any read.
    assert.equal(open.status, 3, open.stderr);
    assert.match(open.stderr, /perps_not_enabled/);
    assert.deepEqual(tried(), [], "enable and open stop before any request");
    // close-all: never stopped by the limits. With no price band chosen it stops before any read (exit 3).
    assert.equal(close.status, 3, close.stderr);
    assert.match(close.stderr, /perp_price_band/);
    assert.deepEqual(tried(), [], "close-all stops before any request");
    // With a band it goes on to read Hyperliquid mainnet: the stub refuses the read, and nothing is signed or sent.
    const banded = run("perps", "close-all", "--slippage-bps", "50");
    assert.equal(banded.status, 1, banded.stderr);
    assert.match(banded.stderr, /could not be read.*Nothing was sent/);
    assert.ok(tried().length > 0 && tried().every((u) => u === "https://api.hyperliquid.xyz/info"), tried().join(", "));
  } else {
    // Slice 5: `perps open` exists; on mainnet it is refused before anything is read (close too).
    for (const r of [en, open, close]) {
      assert.equal(r.status, 3);
      assert.match(r.stderr, /hl_mainnet_disabled/);
    }
    assert.deepEqual(tried(), []);
  }
  // Unknown subcommands are usage.
  assert.equal(run("perps", "trade").status, 2);
  assert.match(run("help").stdout, /perps enable --key-days <1-180>/);
});
