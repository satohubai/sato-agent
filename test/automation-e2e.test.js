// A rule run for real: `runDue` starts the kit's own `send` and `swap` as a person would, against a stand-in Base node on this
// computer (the swap's venue is test/stubs/auto-swap-evm.mjs). Nothing but that server can be reached.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { keccak256 } from "viem";
import { freshHome, raisesTakeEffect } from "./helpers.js";

const home = freshHome();
const TO = "0x1111111111111111111111111111111111111111";
const ETH_FEED = "0x71041dddad3595f9ced3dccfbe3d1f4b0a16bb70";
const SWAPS = join(home, "test-swaps.log");
const hex = (n) => `0x${BigInt(n).toString(16)}`;
const word = (n) => `0x${BigInt(n).toString(16).padStart(64, "0")}`;

const sent = [];
let server;
let url;
before(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const j = JSON.parse(raw);
      const block = { number: hex(100), hash: word(1), parentHash: word(0), timestamp: hex(1_800_000_000), baseFeePerGas: hex(1_000_000), gasLimit: hex(30_000_000), gasUsed: "0x0", miner: TO, nonce: "0x0000000000000000", difficulty: "0x0", totalDifficulty: "0x0", extraData: "0x", logsBloom: `0x${"0".repeat(512)}`, mixHash: word(7), sha3Uncles: word(0), stateRoot: word(0), receiptsRoot: word(0), transactionsRoot: word(0), size: "0x1", transactions: [], uncles: [] };
      const call = (p) => {
        const sel = String(p.data).slice(0, 10);
        // Chainlink's ETH/USD feed on Base: $2,500, updated just now. Any other feed read (the sequencer's) says up for a day.
        const now = BigInt(Math.floor(Date.now() / 1000));
        const round = (answer, at) => `0x${[1n, answer, at, at, 1n].map((n) => n.toString(16).padStart(64, "0")).join("")}`;
        if (sel === "0xfeaf968c") return String(p.to).toLowerCase() === ETH_FEED ? round(2500n * 10n ** 8n, now) : round(0n, now - 86_400n);
        if (sel === "0x313ce567") return word(String(p.to).toLowerCase() === ETH_FEED ? 8 : 6);
        if (sel === "0x70a08231") return word(1_000_000_000n);
        return word(0);
      };
      const ok = (data) => ({ status: "0x1", returnData: data, gasUsed: "0x5208", logs: [] });
      const results = {
        eth_chainId: () => hex(8453),
        eth_getCode: () => "0x",
        eth_call: ([p]) => call(p),
        eth_getBalance: () => hex(10n ** 17n),
        eth_blockNumber: () => hex(100),
        eth_getBlockByNumber: () => block,
        eth_maxPriorityFeePerGas: () => "0x1",
        eth_gasPrice: () => hex(1_000_000),
        eth_estimateGas: () => "0x5208",
        eth_getTransactionCount: () => "0x0",
        eth_simulateV1: ([p]) => [{ calls: p.blockStateCalls[0].calls.map(() => ok(word(0))) }],
        eth_sendRawTransaction: ([tx]) => (sent.push(tx), keccak256(tx)),
        eth_getTransactionReceipt: ([h]) => ({ transactionHash: h, status: "0x1", blockNumber: hex(100), blockHash: word(1), transactionIndex: "0x0", from: TO, to: TO, gasUsed: "0x5208", cumulativeGasUsed: "0x5208", effectiveGasPrice: hex(1_000_000), logs: [], logsBloom: `0x${"0".repeat(512)}`, type: "0x2", contractAddress: null }),
      };
      const result = results[j.method]?.(j.params);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(result === undefined ? { jsonrpc: "2.0", id: j.id, error: { code: -32601, message: `method ${j.method} not found` } } : { jsonrpc: "2.0", id: j.id, result }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${server.address().port}`;
  // What the kit's child processes get from this one.
  Object.assign(process.env, { SATO_AGENT_BASE_RPC: url, SATO_AGENT_MCP_URL: `${url}/api/mcp`, SATO_TEST_AUTO_SWAPS: SWAPS });
  process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, `--import=${new URL("./stubs/only-local.mjs", import.meta.url).href}`, `--import=${new URL("./stubs/auto-swap-register.mjs", import.meta.url).href}`].filter(Boolean).join(" ");
});
after(() => {
  server?.closeAllConnections?.();
  server?.close();
});

async function kit() {
  const { initWallet } = await import("../src/wallet.js");
  const { setPolicy } = await import("../src/policy.js");
  const rules = await import("../src/automation/rules.js");
  const runner = await import("../src/automation/runner.js");
  const store = await import("../src/automation/store.js");
  return { initWallet, setPolicy, ...rules, ...runner, ...store };
}
let n = 0;
function keep(k, type, flags) {
  const id = `re2e0000${++n}`;
  const rule = { id, ...k.buildRule(type, flags), created_at: new Date(Date.now() - 1000).toISOString(), expires_at: null, enabled: true, paused: false, disabled_reason: null, pending: null };
  k.commitRules(() => [rule], { status: "test", rule: id }, { fromNothing: true });
  return rule;
}

test("setup: a wallet with limits", async () => {
  const k = await kit();
  k.initWallet();
  k.setPolicy({ chains: "base", perTx: "20", perDay: "30", approval: "auto", swaps: "on", swapSlippageBps: "100", maxTradesPerDay: "5" });
  raisesTakeEffect();
});

test("a scheduled send goes through the real `send`: sent once, in the ledger, priced, and not again for the same time", async () => {
  const k = await kit();
  const rule = keep(k, "recurring", { do: "send", chain: "base", to: TO, amount: "0.001", asset: "ETH", schedule: "every 1d", "max-usd-per-run": "5" });
  const at = Date.parse(rule.created_at) + 500;
  const first = await k.runDue({ clock: () => at });
  assert.deepEqual(first.runs.map((r) => [r.state, r.usd]), [["ok", 2.5]], JSON.stringify(first.runs));
  assert.equal(sent.length, 1);
  assert.deepEqual((await k.runDue({ clock: () => at + 60_000 })).runs, []);
  assert.equal(sent.length, 1, "sent once");
  const ledger = readFileSync(join(home, "ledger.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(ledger.some((r) => r.kind === "send"), "the send is in the wallet's ledger like any other");
});

test("the wallet's own limit refuses a rule's send before anything is sent", async () => {
  const k = await kit();
  const rule = keep(k, "recurring", { do: "send", chain: "base", to: TO, amount: "0.01", asset: "ETH", schedule: "every 1d" });
  const before = sent.length;
  const out = await k.runDue({ clock: () => Date.parse(rule.created_at) + 500 });
  assert.deepEqual(out.runs.map((r) => r.state), ["refused"], JSON.stringify(out.runs));
  assert.equal(sent.length, before);
});

test("a limit buy goes through the real `swap`: a quote that can pay less than the bound signs nothing; one that cannot fills once", async () => {
  const k = await kit();
  const swaps = () => (existsSync(SWAPS) ? readFileSync(SWAPS, "utf8").split("\n").filter(Boolean).length : 0);
  // At $2,500 the trigger is met, but 1% slippage lets the swap pay 0.00396 ETH and the bound asks 10/2520 = 0.00396826.
  const tight = keep(k, "limit", { chain: "base", from: "USDC", to: "ETH", amount: "10", "max-price": "2520" });
  const refused = await k.runDue({});
  assert.deepEqual(refused.runs.map((r) => [r.rule, r.state, r.rules]), [[tight.id, "refused", ["price_bound"]]], JSON.stringify(refused.runs));
  assert.equal(swaps(), 0);
  assert.equal(k.readRules().rules[0].enabled, true);

  const open = keep(k, "limit", { chain: "base", from: "USDC", to: "ETH", amount: "10", "max-price": "2600" });
  const filled = await k.runDue({});
  assert.deepEqual(filled.runs.map((r) => [r.rule, r.state]), [[open.id, "ok"]], JSON.stringify(filled.runs));
  assert.equal(swaps(), 1);
  assert.equal(k.readRules().rules[0].enabled, false);
});

test("a flagged swap follows the owner's --trade-warnings: `ask` skips the run and names the setting, `auto` runs it with the warning recorded", async () => {
  const k = await kit();
  const swaps = () => readFileSync(SWAPS, "utf8").split("\n").filter(Boolean).length;
  const before = swaps();
  k.setPolicy({ swapSlippageBps: "400" });
  raisesTakeEffect();
  const flagged = { do: "swap", chain: "base", from: "USDC", to: "ETH", amount: "10", "slippage-bps": "400", schedule: "every 1d" };
  const at = (r) => Date.parse(r.created_at) + 500;
  const asks = keep(k, "recurring", flagged);
  const [skipped] = (await k.runDue({ clock: () => at(asks) })).runs;
  assert.equal(skipped.state, "needs_approval", JSON.stringify(skipped));
  assert.match(skipped.message, /sato-agent policy set --trade-warnings auto/);
  assert.deepEqual(skipped.warnings.map((w) => w.code), ["slippage_over_300_bps"]);
  assert.equal(swaps(), before);

  k.setPolicy({ tradeWarnings: "auto" });
  const goes = keep(k, "recurring", flagged);
  const [ran] = (await k.runDue({ clock: () => at(goes) })).runs;
  assert.equal(ran.state, "ok", JSON.stringify(ran));
  assert.deepEqual(ran.warnings.map((w) => w.code), ["slippage_over_300_bps"]);
  assert.equal(swaps(), before + 1);
});
