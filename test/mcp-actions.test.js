// The action tools of `sato-agent mcp`, through an in-memory MCP client, against a stand-in Base node. Each tool call runs the real
// command in a child process. What was "sent" is counted at the node: eth_sendRawTransaction.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { keccak256 } from "viem";
import { freshHome, raisesTakeEffect } from "./helpers.js";

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const FEED = "0x71041dddad3595f9ced3dccfbe3d1f4b0a16bb70";
const TO = "0x1111111111111111111111111111111111111111";
const hex = (n) => `0x${BigInt(n).toString(16)}`;
const word = (n) => `0x${BigInt(n).toString(16).padStart(64, "0")}`;

const sent = [];
let server;
before(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const j = JSON.parse(raw);
      const block = { number: hex(100), hash: word(1), parentHash: word(0), timestamp: hex(Math.floor(Date.now() / 1000)), baseFeePerGas: hex(1_000_000), gasLimit: hex(30_000_000), gasUsed: "0x0", miner: TO, nonce: "0x0000000000000000", difficulty: "0x0", totalDifficulty: "0x0", extraData: "0x", logsBloom: `0x${"0".repeat(512)}`, mixHash: word(7), sha3Uncles: word(0), stateRoot: word(0), receiptsRoot: word(0), transactionsRoot: word(0), size: "0x1", transactions: [], uncles: [] };
      const call = (p) => {
        const sel = String(p.data).slice(0, 10);
        if (String(p.to).toLowerCase() === FEED) {
          if (sel === "0x313ce567") return word(8);
          return `0x${[1n, 2500n * 10n ** 8n, 1n, BigInt(Math.floor(Date.now() / 1000)), 1n].map((n) => n.toString(16).padStart(64, "0")).join("")}`;
        }
        if (sel === "0x313ce567") return word(6);
        if (sel === "0x70a08231") return word(10n ** 24n);
        return word(1);
      };
      const ok = (data) => ({ status: "0x1", returnData: data, gasUsed: "0x5208", logs: [] });
      const results = {
        eth_chainId: () => hex(8453),
        eth_getCode: () => "0x",
        eth_call: ([p]) => call(p),
        eth_estimateGas: () => "0xc350",
        eth_getBalance: () => hex(10n ** 17n),
        eth_blockNumber: () => hex(100),
        eth_getBlockByNumber: () => block,
        eth_maxPriorityFeePerGas: () => "0x1",
        eth_gasPrice: () => hex(1_000_000),
        eth_getTransactionCount: () => "0x0",
        eth_simulateV1: ([p]) => [{ calls: p.blockStateCalls[0].calls.map((c, i) => (i === 2 ? { ...ok("0x"), gasUsed: "0xc350" } : ok(word(i === 4 ? 10n ** 21n : 0)))) }],
        eth_sendRawTransaction: ([tx]) => (sent.push(tx), keccak256(tx)),
        eth_getTransactionReceipt: ([h]) => ({ transactionHash: h, status: "0x1", blockNumber: hex(100), blockHash: word(1), transactionIndex: "0x0", from: TO, to: TO, gasUsed: "0xc350", cumulativeGasUsed: "0xc350", effectiveGasPrice: hex(1_000_000), logs: [], logsBloom: `0x${"0".repeat(512)}`, type: "0x2", contractAddress: null }),
      };
      const result = results[j.method]?.(j.params);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(result === undefined ? { jsonrpc: "2.0", id: j.id, error: { code: -32601, message: "method not found" } } : { jsonrpc: "2.0", id: j.id, result }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  // The commands the server runs inherit these.
  process.env.SATO_AGENT_BASE_RPC = `http://127.0.0.1:${server.address().port}`;
  process.env.SATO_AGENT_MCP_URL = "http://127.0.0.1:9/api/mcp";
});
after(() => {
  server?.closeAllConnections?.();
  server?.close();
});

/** The CLI, as the owner types it, in the home of the current test. */
function cli(...args) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [BIN, ...args], { env: process.env });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.stdin.end();
    p.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}
const ran = async (...args) => {
  const r = await cli(...args);
  assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}${r.stdout}`);
  return r;
};
/** The owner's approval, as two commands: the first prints the code. */
async function approved(...args) {
  const asked = await cli(...args);
  assert.equal(asked.status, 5, asked.stderr + asked.stdout);
  return ran(...args, "--approve", /--approve ([0-9a-f]{8})/.exec(asked.stderr)[1]);
}

async function agent() {
  freshHome();
  await ran("init");
  await ran("policy", "set", "--chains", "base", "--per-tx", "70", "--per-day", "100", "--approval", "auto", "--check-gate", "off");
}
async function turnOn() {
  await approved("mcp", "actions", "on");
  raisesTakeEffect();
}

async function connect(t, options) {
  const { buildServer } = await import("../src/mcp/server.js");
  const built = buildServer(options);
  const [near, far] = InMemoryTransport.createLinkedPair();
  await built.server.connect(far);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(near);
  t.after(() => client.close());
  return {
    client,
    names: async () => (await client.listTools()).tools.map((x) => x.name),
    tools: async () => (await client.listTools()).tools,
    call: async (name, args = {}) => (await client.callTool({ name, arguments: args })).structuredContent,
  };
}

const SPENDING = ["send", "swap", "bridge", "pay", "checkout", "giftcard_buy", "perps_open", "perps_close", "exchange_order", "exchange_cancel", "auto_pause"];
const SEND = { chain: "base", to: TO, amount: "1" };

test("off (the default): no action tool is listed, a call by name is refused, and nothing is sent", async (t) => {
  await agent();
  const s = await connect(t);
  const names = await s.names();
  assert.deepEqual(names.filter((n) => SPENDING.includes(n)), []);
  assert.ok(names.includes("mcp_status") && names.includes("kit_status"));
  const before = sent.length;
  for (const args of [SEND, { ...SEND, dry_run: false, job_id: "x-1" }]) {
    const d = await s.call("send", args);
    assert.deepEqual([d.sato_agent.ok, d.sato_agent.exit_code, d.refused[0].rule], [false, 3, "mcp_actions_off"]);
  }
  assert.equal(sent.length, before);
  const status = await s.call("mcp_status");
  assert.deepEqual([status.actions.on, status.actions.tools, status.limits.max_usd_per_day, status.limits.left_usd_24h], [false, [], 100, 100]);
  assert.match(status.signers.evm.address, /^0x[0-9a-fA-F]{40}$/);
});

test("turning them on waits 24 hours after the owner's approval; turning off is at once", async (t) => {
  await agent();
  const s = await connect(t);
  await approved("mcp", "actions", "on");
  assert.deepEqual((await s.names()).filter((n) => SPENDING.includes(n)), [], "still waiting");
  const waiting = await s.call("mcp_status");
  assert.equal(waiting.actions.on, false);
  assert.ok(Date.parse(waiting.actions.starts_at) > Date.now() + 23 * 3_600_000);
  raisesTakeEffect();
  const names = await s.names();
  assert.deepEqual(SPENDING.filter((n) => !names.includes(n)), []);
  await ran("mcp", "actions", "off");
  assert.deepEqual((await s.names()).filter((n) => SPENDING.includes(n)), []);
});

test("on: dry run, then execute by job_id sends once; a replay is `existing`; other terms conflict; no job_id is refused", async (t) => {
  await agent();
  await turnOn();
  const s = await connect(t);
  const before = sent.length;
  const plan = await s.call("send", SEND);
  assert.equal(plan.sato_agent.ok, true, JSON.stringify(plan));
  assert.deepEqual([plan.mcp.dry_run, plan.dry_run], [true, true]);
  assert.match(plan.mcp.job_id, /^job_[0-9a-f]{16}$/);
  assert.equal(sent.length, before);

  const none = await s.call("send", { ...SEND, dry_run: false });
  assert.deepEqual([none.sato_agent.ok, none.sato_agent.exit_code], [false, 2]);
  const changed = await s.call("send", { ...SEND, amount: "2", dry_run: false, job_id: plan.mcp.job_id });
  assert.equal(changed.refused[0].rule, "job_conflict");
  assert.equal(sent.length, before);

  const go = { ...SEND, dry_run: false, job_id: plan.mcp.job_id };
  const done = await s.call("send", go);
  assert.equal(done.sato_agent.ok, true, JSON.stringify(done));
  assert.equal(done.job_id, plan.mcp.job_id);
  assert.equal(sent.length, before + 1);
  const again = await s.call("send", go);
  assert.deepEqual([again.sato_agent.ok, again.existing], [true, true], JSON.stringify(again));
  // A new server has no memory of the dry run: the kit's own job record still refuses other terms.
  const fresh = await connect(t);
  const other = await fresh.call("send", { ...go, amount: "2" });
  assert.equal(other.refused[0].rule, "job_conflict");
  assert.equal(sent.length, before + 1);
});

test("on: over a limit is refused with the rule and no prompt; a stopped kit refuses; --read-only lists none", async (t) => {
  await agent();
  await turnOn();
  const s = await connect(t);
  const before = sent.length;
  const over = await s.call("send", { ...SEND, amount: "71", dry_run: false, job_id: "over-1" });
  assert.deepEqual([over.sato_agent.ok, over.sato_agent.exit_code], [false, 3], JSON.stringify(over));
  assert.ok(over.refused.length && !("needs_approval" in over));

  const only = await connect(t, { readOnly: true });
  assert.deepEqual((await only.names()).filter((n) => SPENDING.includes(n)), []);
  assert.equal((await only.call("send", SEND)).refused[0].rule, "mcp_actions_read_only");

  await ran("stop");
  const stopped = await s.call("send", { ...SEND, dry_run: false, job_id: "stop-1" });
  assert.deepEqual([stopped.sato_agent.ok, stopped.sato_agent.exit_code], [false, 3], JSON.stringify(stopped));
  assert.equal(sent.length, before);
});

test("on: the schemas take no flag, unit or field the kit does not offer, and a module the owner removed takes its tools with it", async (t) => {
  await agent();
  await turnOn();
  const s = await connect(t);
  const before = sent.length;
  for (const extra of [{ approve: "abcd1234" }, { skip_check: true }, { "--approve": "abcd1234" }, { give_up: true }, { home: "/tmp" }]) {
    const d = await s.call("send", { ...SEND, dry_run: false, job_id: "f-1", ...extra });
    assert.deepEqual([d.sato_agent.ok, d.sato_agent.exit_code], [false, 2], JSON.stringify(extra));
  }
  for (const bad of [{ ...SEND, to: "--approve=1" }, { ...SEND, chain: "polygon-nope" }, { ...SEND, amount: "-1" }, { ...SEND, job_id: "no spaces" }]) assert.equal((await s.call("send", bad)).sato_agent.exit_code, 2, JSON.stringify(bad));
  assert.equal(sent.length, before);
  for (const tool of await s.tools()) {
    if (!SPENDING.includes(tool.name)) continue;
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(tool.annotations.readOnlyHint, false);
    assert.doesNotMatch(JSON.stringify(Object.keys(tool.inputSchema.properties)), /approve|skip|give|force/i, tool.name);
    assert.match(tool.description, /never approves, raises a limit or changes a setting/);
  }

  await ran("policy", "set", "--modules", "payments");
  const names = await s.names();
  assert.ok(!names.includes("swap") && !names.includes("perps_open") && !names.includes("exchange_order"), names.join(" "));
  assert.ok(["send", "pay", "perps_close", "exchange_cancel", "auto_pause"].every((n) => names.includes(n)), names.join(" ")); // the last three only lower
  assert.equal((await s.call("swap", { chain: "base", from: "USDC", to: "ETH", amount: "1" })).sato_agent.ok, false);
});

test("on: where the owner asks to be asked, the answer says so, carries no code, and nothing is sent", async (t) => {
  await agent();
  await turnOn();
  await ran("policy", "set", "--approval", "ask");
  const s = await connect(t);
  const before = sent.length;
  const d = await s.call("send", { ...SEND, dry_run: false, job_id: "ask-1" });
  assert.deepEqual([d.sato_agent.result, d.sato_agent.exit_code, d.sato_agent.next.by], ["needs_approval", 5, "owner"], JSON.stringify(d));
  assert.match(d.sato_agent.next.message, /Do not ask them for a code/);
  assert.doesNotMatch(JSON.stringify(d), /--approve [0-9a-f]{8}/);
  assert.equal(sent.length, before);
});

test("on: a call that outlives its time limit says the outcome is not known, and the command is left to finish once", async (t) => {
  await agent();
  await turnOn();
  const s = await connect(t, { timeoutMs: 1 });
  const before = sent.length;
  const d = await s.call("send", { ...SEND, dry_run: false, job_id: "slow-1" });
  assert.deepEqual([d.sato_agent.ok, d.sato_agent.result], [false, "unknown"], JSON.stringify(d));
  assert.doesNotMatch(d.sato_agent.error.message ?? "", /nothing was (signed|sent)/i);
  assert.match(d.sato_agent.next.message, /job/);
  for (let i = 0; i < 300 && sent.length === before; i += 1) await new Promise((r) => setTimeout(r, 100));
  assert.equal(sent.length, before + 1, "the command finished on its own");
});

// One call of every action tool as the real command line reads it, with every request refused before it leaves (test/stubs/no-network.mjs).
// What matters is that no tool makes a command line the kit refuses as usage, and that each answer is its own command's document.
test("on: every action tool's command line is one the kit reads", async (t) => {
  await agent();
  await turnOn();
  const s = await connect(t);
  const was = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `${was ?? ""} --import=${new URL("./stubs/no-network.mjs", import.meta.url).href}`;
  t.after(() => (process.env.NODE_OPTIONS = was ?? ""));
  const before = sent.length;
  const spending = {
    send: SEND,
    swap: { chain: "base", from: "USDC", to: "ETH", amount: "1", slippage_bps: 50 },
    bridge: { from_chain: "base", to_chain: "arbitrum", asset: "USDC", amount: "1", receive: "USDC" },
    pay: { url: "https://127.0.0.1:9/x", chain: "base", method: "POST", data: '{"a":1}' },
    checkout: { to: TO, amount: "1", chain: "base" },
    giftcard_buy: { product: "steam-usa", value: "10", refill: "x@example.com", chain: "base" },
    perps_open: { market: "BTC", side: "buy", size: "0.001", leverage: 2, slippage_bps: 50 },
    perps_close: { market: "BTC", slippage_bps: 50 },
    exchange_order: { product: "BTC-USD", side: "buy", limit: "10", quote_size: "5", ioc: true },
  };
  const calls = Object.entries(spending).flatMap(([name, args]) => [[name, args], [name, { ...args, dry_run: false, job_id: `line-${name}` }]]);
  calls.push(["exchange_cancel", { order: "line-exchange_order" }]);
  for (const [name, args] of calls) {
    const d = await s.call(name, args);
    const where = `${name} ${args.dry_run === false ? "execute" : "first call"}: ${JSON.stringify(d).slice(0, 600)}`;
    assert.ok(!["usage", "unsupported_flag", "no_result", "unknown_tool"].includes(d.sato_agent.error?.code), where);
    assert.notEqual(d.sato_agent.exit_code, 2, where);
  }
  // The rule command reads its word: this folder just has no such rule.
  assert.match((await s.call("auto_pause", { rule: "r00000001" })).sato_agent.error.message, /no rule with that id/);
  assert.equal(sent.length, before);
});
