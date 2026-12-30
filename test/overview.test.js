// `sato-agent overview`: what it reports, and that it only looks. Every run is the real CLI against a fake of the chains and of
// Hyperliquid (test/stubs/overview-world.mjs), with a recorder of the files it touches (test/stubs/record-run.mjs).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { freshHome, raisesTakeEffect } from "./helpers.js";

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const stub = (name) => new URL(`./stubs/${name}`, import.meta.url).href;
const TOKEN = "0x1111111111111111111111111111111111111111";
const TO = "0x2222222222222222222222222222222222222222";

const { initWallet, addresses } = await import("../src/wallet.js");
const { setPolicy, loadPolicy } = await import("../src/policy.js");
const { record, release, reserve } = await import("../src/ledger.js");

/** Run the CLI in `home`: its result, the requests it made and the files of the home it touched. */
function run(home, args, { world = {}, env = {} } = {}) {
  const scratch = join(home, "..");
  const log = join(scratch, "files.log");
  const requests = join(scratch, "requests.log");
  writeFileSync(log, "");
  writeFileSync(requests, "");
  const r = spawnSync(process.execPath, ["--import", stub("record-run.mjs"), "--import", stub("overview-world.mjs"), BIN, ...args], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: scratch,
      TMPDIR: process.env.TMPDIR,
      SATO_AGENT_HOME: home,
      SATO_AGENT_BASE_RPC: "http://base.fake.test",
      SATO_AGENT_SOLANA_RPC: "http://solana.fake.test",
      SATO_TEST_RUN_LOG: log,
      SATO_TEST_WATCH: home,
      SATO_TEST_REQUESTS: requests,
      SATO_TEST_OVERVIEW: JSON.stringify(world),
      ...env,
    },
  });
  return {
    ...r,
    requests: readFileSync(requests, "utf8").split("\n").filter(Boolean),
    touched: readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("file ")).map((l) => ({ call: l.split(" ")[1], name: basename(l.slice(l.indexOf(" ", 5) + 1)) })),
  };
}

const json = (r) => {
  assert.equal(r.status, 0, r.stderr || r.stdout);
  return JSON.parse(r.stdout);
};

const contents = (home) => Object.fromEntries(readdirSync(home).sort().map((f) => [f, [statSync(join(home, f)).isDirectory() ? null : readFileSync(join(home, f), "base64"), statSync(join(home, f)).mtimeMs]]));

/** A home with a wallet, limits on Base and Solana, and `ledger` run to add its lines. */
async function home(more = {}, ledger = async () => {}) {
  const dir = freshHome();
  initWallet();
  setPolicy({ chains: "base,solana", perTx: "50", perDay: "100", approval: "auto", ...more });
  raisesTakeEffect();
  await ledger();
  return dir;
}

const spend = (s) => reserve(loadPolicy(), { kind: "send", chain: "base", asset: "USDC", usd: 3, to: TO, ...s });

test("happy path: balances, prices only where there is a feed, limits, the total and nothing unread", async () => {
  const dir = await home();
  const v = json(run(dir, ["overview", "--json"]));
  const [base, sol] = v.chains;
  assert.deepEqual([base.chain, base.status, sol.chain, sol.status], ["base", "read", "solana", "read"]);
  assert.equal(base.address, v.wallet.evm);
  assert.equal(base.native.amount, "0.01");
  assert.equal(base.native.usd, 20);
  assert.match(base.native.price.source, /^chainlink:base:/);
  assert.equal(sol.native.amount_units, "2000000000");
  assert.equal(sol.native.usd, 4000);
  const usdc = base.stablecoins.find((s) => s.symbol === "USDC");
  assert.deepEqual([usdc.amount, usdc.amount_units, usdc.decimals, usdc.usd, usdc.price, usdc.spendable], ["25.5", "25500000", 6, null, null, "25.5"]);
  assert.equal(v.stablecoins_total.amount, "32.75");
  assert.deepEqual([v.spending.max_usd_per_tx, v.spending.max_usd_per_day, v.spending.used_24h_usd, v.spending.remaining_24h_usd], [50, 100, 0, 100]);
  assert.deepEqual([v.spending.stopped, v.spending.frozen], [null, []]);
  assert.deepEqual(v.perps, { enabled: true, set_up: false, status: "not_set_up" });
  assert.deepEqual(v.notes, []);
  for (const figure of [base.native, usdc, v.spending, v.stablecoins_total]) assert.ok(figure.read_at);
  const human = run(dir, ["overview"]);
  assert.equal(human.status, 0, human.stderr);
  for (const want of [addresses().base, addresses().solana, "25.5 USDC: 25.5 spendable", "Perps: not set up yet"]) assert.ok(human.stdout.includes(want), `${want}\n${human.stdout}`);
});

test("a chain whose RPC fails is unread, the rest still prints, and the total is unknown", async () => {
  const dir = await home();
  const v = json(run(dir, ["overview", "--json"], { world: { down: ["solana"] } }));
  assert.deepEqual(v.chains.map((c) => c.status), ["read", "unread"]);
  assert.equal(v.chains[1].native, null);
  assert.ok(v.chains[1].address && v.chains[1].reason);
  assert.equal(v.stablecoins_total.amount, null);
  assert.match(v.stablecoins_total.reason, /solana/);
  assert.ok(v.notes.some((n) => n.what === "Solana balances"));
});

test("--chain reads one chain only; an unknown chain is a usage error", async () => {
  const dir = await home();
  const r = run(dir, ["overview", "--chain", "solana", "--json"]);
  assert.deepEqual(json(r).chains.map((c) => c.chain), ["solana"]);
  assert.equal(json(r).stablecoins_total.amount, "7.25");
  assert.equal(run(dir, ["overview", "--chain", "nope"]).status, 2);
});

test("a token the ledger shows bought is read live, and with no feed its USD value is null", async () => {
  const dir = await home({}, async () => {
    const e = await spend({ kind: "swap", to: TO, asset: undefined, asset_in: "USDC", asset_out: "DOGE", token_out: TOKEN, amount_in: "3" });
    record({ id: e.id, status: "confirmed", amount_out: "5" });
  });
  const [base] = json(run(dir, ["overview", "--chain", "base", "--json"])).chains;
  assert.equal(base.tokens.length, 1);
  const [t] = base.tokens;
  assert.deepEqual([t.symbol, t.amount, t.decimals, t.usd, t.price], ["DOGE", "5", 18, null, null]);
});

test("reservations and held spends are listed apart and taken off what is spendable; commitments come from the ledger", async () => {
  const dir = await home({}, async () => {
    await spend({ usd: 2 });
    const signed = await spend({ usd: 4, amount: "4" });
    record({ id: signed.id, status: "signed", tx: `0x${"ab".repeat(32)}` });
    const gone = await spend({ usd: 9 });
    release(gone, "failed before signing");
    const swap = await spend({ kind: "swap", usd: 1, asset: undefined, asset_in: "USDC", asset_out: "DOGE", token_in: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", token_out: TOKEN, amount_in: "1" });
    record({ id: swap.id, status: "approved", approve_tx: `0x${"cd".repeat(32)}` });
    const bridge = await spend({ kind: "bridge", chain_out: "solana", usd: 5, asset: undefined, asset_in: "USDC", asset_out: "USDC", amount_in: "5", take_amount: "4.9" });
    record({ id: bridge.id, status: "sent", tx: `0x${"ef".repeat(32)}` });
    const card = await spend({ kind: "x402", usd: 6, purchase: "giftcard", invoice_id: "inv1", product: "amazon-us" });
    record({ id: card.id, status: "confirmed" });
    record({ kind: "giftcard", status: "delivered", invoice_id: "inv1", product: "amazon-us", codes_saved: true });
    const paid = await spend({ kind: "x402", usd: 0.5, url: "https://api.example.test/data?key=hidden" });
    record({ id: paid.id, status: "signed_unsettled" });
    record({ kind: "passport", status: "joined", passport: "sato:agt:abcdefghjkmn" });
  });
  const v = json(run(dir, ["overview", "--chain", "base", "--json"]));
  assert.deepEqual(v.spending.reservations.map((u) => u.usd), [2]);
  assert.deepEqual(v.spending.held.map((u) => u.usd).sort((a, b) => a - b), [0.5, 1, 4]);
  assert.equal(v.spending.used_24h_usd, 18.5);
  assert.equal(v.spending.remaining_24h_usd, 81.5);
  const usdc = v.chains[0].stablecoins.find((s) => s.symbol === "USDC");
  assert.deepEqual([usdc.held, usdc.spendable], ["7.5", "18"]);
  const c = v.commitments;
  assert.equal(c.allowances.length, 1);
  assert.deepEqual([c.allowances[0].amount_units, c.allowances[0].source], ["1000000", "allowance read on Base"]);
  assert.deepEqual(c.bridges.map((b) => [b.status, b.destination]), [["sent", "unknown"]]);
  assert.deepEqual(c.purchases.shown.map((p) => [p.type, p.state]), [["giftcard", "delivered"]]);
  assert.deepEqual(c.x402_awaiting.shown.map((x) => [x.resource, x.usd]), [["https://api.example.test/data", 0.5]]);
  assert.deepEqual([c.passport.passport, c.passport.last_recorded], ["sato:agt:abcdefghjkmn", "joined"]);
  assert.ok(!JSON.stringify(v).includes("hidden"));
});

test("a stopped folder says so", async () => {
  const dir = await home();
  writeFileSync(join(dir, "stop.json"), "{}");
  assert.equal(json(run(dir, ["overview", "--json"])).spending.stopped.reason, "owner");
});

test("a policy.json changed outside the kit shows as frozen", async () => {
  const dir = await home();
  writeFileSync(join(dir, "policy.json"), JSON.stringify({ chains: ["base"], max_usd_per_day: 999999 }));
  const v = json(run(dir, ["overview", "--json"]));
  assert.ok(v.spending.frozen.some((p) => p.rule === "policy_tampered"), JSON.stringify(v.spending.frozen));
});

/** Perps set up here, as the seal records it. The file's content does not matter: a look never opens it. */
async function perpsSetUp() {
  const { commitPerps } = await import("../src/integrity.js");
  commitPerps("{}\n", { kind: "test", status: "perps_written_by_hand" });
}

test("perps on but never set up: Hyperliquid is not asked, so this wallet's address is not sent there", async () => {
  const dir = await home();
  for (const args of [["overview"], ["overview", "--json"], ["report", "--json"]]) {
    const r = run(dir, args);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.requests.filter((l) => /hyperliquid/i.test(l)), [], args.join(" "));
  }
  assert.match(run(dir, ["overview"]).stdout, /Perps: not set up yet .*Hyperliquid was not asked about this wallet/);
});

test("perps enabled on testnet: that network's account, positions and resting orders, labelled", async () => {
  const dir = await home({ perps: "on", perpMarkets: "BTC", perpMaxOrder: "100", perpMaxDay: "300", perpMaxLeverage: "3", perpMaxOrdersPerDay: "10" }, perpsSetUp);
  const r = run(dir, ["overview", "--json"], { env: { SATO_AGENT_HL_TESTNET: "1" } });
  const p = json(r).perps;
  assert.deepEqual([p.enabled, p.network, p.status, p.account_value, p.margin_used], [true, "testnet", "read", 150.5, 20]);
  assert.equal(p.positions.length, 1);
  assert.equal(p.open_orders.length, 1);
  assert.ok(r.requests.some((l) => l.startsWith("api.hyperliquid-testnet.xyz/info ")), r.requests.join("\n"));
  assert.ok(!r.requests.some((l) => l.startsWith("api.hyperliquid.xyz")), "mainnet is not asked");

  const down = json(run(dir, ["overview", "--json"], { env: { SATO_AGENT_HL_TESTNET: "1" }, world: { down: ["hyperliquid"] } })).perps;
  assert.deepEqual([down.status, down.account_value, down.margin_used, down.positions], ["unread", null, null, null]);
});

test("it only looks: no wallet or key file opened, nothing written, only reading requests, no key in the output", async () => {
  const dir = await home({ perps: "on", perpMarkets: "BTC", perpMaxOrder: "100", perpMaxDay: "300", perpMaxLeverage: "3", perpMaxOrdersPerDay: "10" }, async () => {
    await perpsSetUp();
    const e = await spend({ usd: 2 });
    record({ id: e.id, status: "signed", tx: `0x${"ab".repeat(32)}` });
  });
  const wallet = JSON.parse(readFileSync(join(dir, "wallet.json"), "utf8"));
  const before = contents(dir);
  for (const args of [["overview"], ["overview", "--json"]]) {
    const r = run(dir, args, { env: { SATO_AGENT_HL_TESTNET: "1" } });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.touched.filter((t) => ["wallet.json", "perps.json"].includes(t.name)), []);
    assert.deepEqual(r.touched.filter((t) => !/^(readFileSync|existsSync|lstatSync|statSync)$/.test(t.call)), []);
    const methods = [...new Set(r.requests.map((l) => l.split(" ")[1]))].sort();
    const reading = ["clearinghouseState", "eth_call", "eth_chainId", "eth_getBalance", "getBalance", "getTokenAccountsByOwner", "openOrders", "orderStatus"];
    assert.deepEqual(methods.filter((m) => !reading.includes(m)), []);
    const solana = Buffer.from(wallet.solana.secret_key_b64, "base64");
    for (const secret of [wallet.evm.private_key.slice(2), wallet.solana.secret_key_b64, solana.toString("hex"), solana.subarray(0, 32).toString("hex")]) {
      assert.ok(secret.length >= 64 && !r.stdout.includes(secret) && !r.stderr.includes(secret), "a secret is in the output");
    }
  }
  assert.deepEqual(contents(dir), before, "the ledger and every file are as they were");
});

test("no wallet: every chain unread, and the folder is not made", async () => {
  const dir = freshHome();
  const v = json(run(dir, ["overview", "--json"]));
  assert.equal(v.wallet, null);
  assert.ok(v.chains.every((c) => c.status === "unread"));
  assert.equal(v.stablecoins_total.amount, null);
  assert.equal(existsSync(dir), false);
});
