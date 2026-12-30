// The action tools of `sato-agent mcp`, through an in-memory MCP client, against a stand-in Base node. Each tool call runs the real
// command in a child process. What was "sent" is counted at the node: eth_sendRawTransaction.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { keccak256 } from "viem";
import { codeAsked, freshHome } from "./helpers.js";

const { chainKeys } = await import("../src/chains.js");
const { reasonFor } = await import("../src/coverage/chains.js");

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const FEED = "0x71041dddad3595f9ced3dccfbe3d1f4b0a16bb70";
const TO = "0x1111111111111111111111111111111111111111";
const hex = (n) => `0x${BigInt(n).toString(16)}`;
const word = (n) => `0x${BigInt(n).toString(16).padStart(64, "0")}`;

const sent = [];
let holdReceipts = null;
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
      const answer = () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(result === undefined ? { jsonrpc: "2.0", id: j.id, error: { code: -32601, message: "method not found" } } : { jsonrpc: "2.0", id: j.id, result }));
      };
      // A test can hold the receipt back, to stop something while a transaction is out and unanswered.
      if (holdReceipts && j.method === "eth_getTransactionReceipt") return void holdReceipts.then(answer);
      answer();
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

/** A wallet with limits and, unless a test leaves it out, `--approval auto`. */
async function agent(...choices) {
  freshHome();
  await ran("init");
  await ran("policy", "set", "--chains", "base", "--per-tx", "70", "--per-day", "100", "--check-gate", "off", ...(choices.length ? choices : ["--approval", "auto"]));
}
/** The action tools turned on by the owner's own approval (they are on anyway until the owner turns them off). */
async function turnOn() {
  await ran("mcp", "actions", "off");
  await approved("mcp", "actions", "on");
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

test("turned off by the owner: no action tool is listed, a call by name is refused, and nothing is sent", async (t) => {
  await agent();
  await ran("mcp", "actions", "off");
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

test("turning them on again takes the owner's approval and is in force at once; turning off is at once", async (t) => {
  await agent();
  const s = await connect(t);
  await ran("mcp", "actions", "off");
  const asked = await cli("mcp", "actions", "on");
  assert.equal(asked.status, 5, asked.stderr + asked.stdout);
  assert.deepEqual((await s.names()).filter((n) => SPENDING.includes(n)), [], "not on without the owner's code");
  const off = await s.call("mcp_status");
  assert.equal(off.actions.on, false);
  assert.ok(!JSON.stringify(off).includes(codeAsked()), "no tool result holds the code");
  await ran("mcp", "actions", "on", "--approve", codeAsked());
  const names = await s.names();
  assert.deepEqual(SPENDING.filter((n) => !names.includes(n)), []);
  assert.equal((await s.call("mcp_status")).actions.on, true);
  await ran("mcp", "actions", "off");
  assert.deepEqual((await s.names()).filter((n) => SPENDING.includes(n)), []);
});

test("on by default: a spend asks until the owner chooses auto or turns the tools on themselves; automated purchases stay automated", async (t) => {
  await agent("--chains", "base"); // no `--approval` choice
  const s = await connect(t);
  const names = await s.names();
  assert.deepEqual(SPENDING.filter((n) => !names.includes(n)), [], "on with nothing chosen about them");
  const before = sent.length;
  const asked = await s.call("send", { ...SEND, dry_run: false, job_id: "default-1" });
  assert.deepEqual([asked.sato_agent.result, asked.sato_agent.exit_code, asked.sato_agent.next.by], ["needs_approval", 5, "owner"], JSON.stringify(asked));
  assert.ok(!JSON.stringify(asked).includes(codeAsked()));
  assert.equal(sent.length, before);
  // Practice is play money, so this default does not ask there. An owner's own "ask" is not this default.
  const { mcpAsks } = await import("../src/policy.js");
  const was = process.env.SATO_AGENT_PRACTICE;
  process.env.SATO_AGENT_PRACTICE = "1";
  assert.equal(mcpAsks({}), false);
  if (was === undefined) delete process.env.SATO_AGENT_PRACTICE;
  else process.env.SATO_AGENT_PRACTICE = was;

  // Purchases the owner automated go ahead, though every other spend here still asks.
  await ran("policy", "set", "--purchases", "auto");
  const bought = await s.call("checkout", { to: TO, amount: "1", chain: "base", dry_run: false, job_id: "default-buy" });
  assert.equal(bought.sato_agent.ok, true, JSON.stringify(bought));
  assert.equal(sent.length, before + 1);
  assert.equal((await s.call("send", { ...SEND, dry_run: false, job_id: "default-2" })).sato_agent.exit_code, 5);
  assert.equal(sent.length, before + 1);

  // Their own `mcp actions on`, approved, acts inside the limits with no `--approval` choice.
  await turnOn();
  const done = await s.call("send", { ...SEND, dry_run: false, job_id: "default-3" });
  assert.equal(done.sato_agent.ok, true, JSON.stringify(done));
  assert.equal(sent.length, before + 2);
});

test("a limits file changed outside the kit: whether the tools are on cannot be told, so they refuse", async (t) => {
  await agent();
  const file = join(process.env.SATO_AGENT_HOME, "policy.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), mcp_actions: true, max_usd_per_tx: 1_000_000 }));
  const s = await connect(t);
  assert.deepEqual((await s.names()).filter((n) => SPENDING.includes(n)), []);
  const before = sent.length;
  const d = await s.call("send", { ...SEND, dry_run: false, job_id: "tampered-1" });
  assert.deepEqual([d.sato_agent.ok, d.refused?.[0]?.rule], [false, "mcp_actions_unknown"], JSON.stringify(d));
  assert.equal((await s.call("mcp_status")).actions.on, null);
  assert.equal(sent.length, before);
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

test("on: a chain the kit does not support for an action is refused with the coverage reason, before the schema", async (t) => {
  await agent();
  await turnOn();
  const s = await connect(t);
  const before = sent.length;
  const cases = [
    ["pay", { url: "https://example.invalid/x", chain: "bnb" }, "bnb", "x402"],
    ["bridge", { from_chain: "bnb", to_chain: "base", asset: "USDC", amount: "1" }, "bnb", "bridge_from"],
  ];
  for (const [tool, input, chain, capability] of cases) {
    const d = await s.call(tool, input);
    assert.deepEqual([d.sato_agent.ok, d.refused?.[0]?.rule, d.refused?.[0]?.observed], [false, "chain_no_feature", chain], `${tool} on ${chain}: ${JSON.stringify(d)}`);
    assert.ok(d.refused[0].message.includes(reasonFor(chain, capability)), `${tool} on ${chain}: ${d.refused[0].message}`);
  }
  // Every chain field of every action tool is held to the matrix: each value the schema takes is supported, and each known chain it
  // does not take has a reason.
  const { ACTION_TOOLS } = await import("../src/mcp/actions.js");
  for (const tool of ACTION_TOOLS) {
    for (const [field, schema] of Object.entries(tool.inputSchema.properties)) {
      if (!schema.enum?.includes("base")) continue;
      const capability = tool.coverage[field];
      assert.ok(capability, `${tool.name}.${field} names a chain and has no capability`);
      for (const key of chainKeys()) if (!schema.enum.includes(key)) assert.notEqual(reasonFor(key, capability), null, `${tool.name}.${field}: ${key}`);
    }
  }
  // Ethereum and Optimism swap like the other EVM chains: the schema takes them and the matrix lets them through, to the command's
  // own checks (here the policy, which names base only).
  const swap = ACTION_TOOLS.find((t2) => t2.name === "swap");
  for (const chain of ["ethereum", "optimism"]) {
    assert.ok(swap.inputSchema.properties.chain.enum.includes(chain), chain);
    const d = await s.call("swap", { chain, from: "USDC", to: "ETH", amount: "1" });
    assert.notEqual(d.refused?.[0]?.rule, "chain_no_feature", `${chain}: ${JSON.stringify(d)}`);
    assert.notEqual(d.sato_agent.exit_code, 2, `${chain}: ${JSON.stringify(d)}`);
  }
  // A word that is no chain of the kit is still the schema's to refuse, and is not repeated.
  const unknown = await s.call("swap", { chain: "nowhere-chain", from: "USDC", to: "ETH", amount: "1" });
  assert.equal(unknown.sato_agent.exit_code, 2);
  assert.doesNotMatch(JSON.stringify(unknown), /nowhere-chain/);
  assert.equal(sent.length, before);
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
  assert.doesNotMatch(JSON.stringify(d), /--approve[ =][0-9a-f]{8}/);
  assert.ok(!JSON.stringify(d).includes(codeAsked()), "the code is in no part of the answer");
  assert.match(d.needs_approval.owner_command, /^sato-agent send /);
  assert.doesNotMatch(d.needs_approval.owner_command, /--approve/);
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

/** NODE_OPTIONS for the commands the server runs, restored after the test. */
function preload(t, ...stubs) {
  const was = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = [was ?? "", ...stubs.map((s) => `--import=${new URL(`./stubs/${s}`, import.meta.url).href}`)].join(" ");
  t.after(() => (process.env.NODE_OPTIONS = was ?? ""));
}
/** How many spends the ledger holds for a job: distinct row ids (a spend's later rows keep its id). */
const reserved = (id) =>
  new Set(
    readFileSync(join(process.env.SATO_AGENT_HOME, "ledger.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l.includes(`"job_id":"${id}"`))
      .map((l) => JSON.parse(l).id),
  ).size;

test("on: pay, checkout and giftcard_buy each run dry, execute once by job_id, and a replay is `existing`", async (t) => {
  await agent();
  await turnOn();
  preload(t, "swap-hub-preload.mjs");
  const s = await connect(t);
  // Purchases ask until the owner automates them, also where every other spend goes ahead.
  const unsent = sent.length;
  const asked = await s.call("checkout", { to: TO, amount: "1", chain: "base", dry_run: false, job_id: "ask-first-1" });
  assert.deepEqual([asked.sato_agent.result, asked.sato_agent.exit_code], ["needs_approval", 5], JSON.stringify(asked));
  assert.ok(!JSON.stringify(asked).includes(codeAsked()));
  assert.equal(sent.length, unsent);
  await ran("policy", "set", "--purchases", "auto"); // in force at once
  const calls = {
    pay: { url: "https://x402.test/evm", chain: "base" },
    checkout: { to: TO, amount: "1", chain: "base" },
    giftcard_buy: { product: "amazon-us", value: "25", chain: "base" },
  };
  for (const [name, args] of Object.entries(calls)) {
    const node = sent.length;
    const plan = await s.call(name, args);
    assert.equal(plan.sato_agent.ok, true, `${name} dry run: ${JSON.stringify(plan).slice(0, 900)}`);
    assert.equal(plan.mcp.dry_run, true);
    assert.deepEqual([reserved(plan.mcp.job_id), sent.length - node], [0, 0], `${name} dry run spent`);
    if (name === "giftcard_buy") assert.deepEqual([plan.invoice_made, plan.price_usdc], [false, null]);
    const go = { ...args, dry_run: false, job_id: plan.mcp.job_id };
    const done = await s.call(name, go);
    assert.equal(done.sato_agent.ok, true, `${name}: ${JSON.stringify(done).slice(0, 900)}`);
    assert.equal(reserved(plan.mcp.job_id), 1, `${name}: ${JSON.stringify(done).slice(0, 900)}`);
    const again = await s.call(name, go);
    assert.equal(again.existing, true, `${name} replay: ${JSON.stringify(again).slice(0, 900)}`);
    assert.equal(reserved(plan.mcp.job_id), 1, `${name} replayed`);
    assert.equal(sent.length - node, name === "checkout" ? 1 : 0, `${name}: transactions at the node`);
  }
});

test("on: the host kills the server mid-spend; a new server returns the stored outcome for the job_id and sends nothing more", async (t) => {
  await agent();
  await turnOn();
  const env = { ...process.env };
  const transport = new StdioClientTransport({ command: process.execPath, args: [BIN, "mcp"], env });
  const client = new Client({ name: "test", version: "0" });
  await client.connect(transport);
  const before = sent.length;
  let release;
  holdReceipts = new Promise((r) => (release = r));
  t.after(() => ((holdReceipts = null), release()));
  const go = { ...SEND, dry_run: false, job_id: "killed-1" };
  const call = client.callTool({ name: "send", arguments: go }).catch((e) => e);
  for (let i = 0; i < 300 && sent.length === before; i += 1) await new Promise((r) => setTimeout(r, 100));
  assert.equal(sent.length, before + 1, "submitted");
  process.kill(transport.pid, "SIGKILL");
  await call;
  holdReceipts = null;
  release();
  const s = await connect(t);
  const job = await s.call("job", { job_id: "killed-1" });
  assert.equal(job.sato_agent.ok, true, JSON.stringify(job));
  assert.match(JSON.stringify(job), /killed-1/);
  const again = await s.call("send", go);
  assert.equal(again.existing, true, JSON.stringify(again));
  assert.equal(sent.length, before + 1);
  assert.equal(reserved("killed-1"), 1);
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
