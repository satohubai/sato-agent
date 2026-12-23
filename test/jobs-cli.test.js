// Job ids and the spending authority deciding `send` (SATO_AGENT_AUTHORITY=on), through the real CLI against a stand-in Base node.
// What was "sent" is counted at the node: eth_sendRawTransaction.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { keccak256 } from "viem";
import { freshHome } from "./helpers.js";

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const PEPE = "0x6982508145454Ce325dDbE47a25d4ec3d2311933";
const FEED = "0x71041dddad3595f9ced3dccfbe3d1f4b0a16bb70";
const TO = "0x1111111111111111111111111111111111111111";
const hex = (n) => `0x${BigInt(n).toString(16)}`;
const word = (n) => `0x${BigInt(n).toString(16).padStart(64, "0")}`;
const text = (s) => `0x${(32).toString(16).padStart(64, "0")}${s.length.toString(16).padStart(64, "0")}${Buffer.from(s).toString("hex").padEnd(64, "0")}`;

const sent = [];
let onSend = null; // called before the node answers a submission
let server;
let url;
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
        if (sel === "0x313ce567") return word(String(p.to).toLowerCase() === PEPE.toLowerCase() ? 18 : 6);
        if (sel === "0x95d89b41") return text("PEPE");
        if (sel === "0x06fdde03") return text("Pepe");
        if (sel === "0x70a08231") return word(10n ** 24n);
        return word(1);
      };
      const ok = (data) => ({ status: "0x1", returnData: data, gasUsed: "0x5208", logs: [] });
      const results = {
        eth_chainId: () => hex(8453),
        eth_getCode: ([a]) => (a.toLowerCase() === PEPE.toLowerCase() ? "0x6080" : "0x"),
        eth_call: ([p]) => call(p),
        eth_estimateGas: () => "0xc350",
        eth_getBalance: () => hex(10n ** 17n),
        eth_blockNumber: () => hex(100),
        eth_getBlockByNumber: () => block,
        eth_maxPriorityFeePerGas: () => "0x1",
        eth_gasPrice: () => hex(1_000_000),
        eth_getTransactionCount: () => "0x0",
        eth_simulateV1: ([p]) => [{ calls: p.blockStateCalls[0].calls.map((c, i) => (i === 2 ? { ...ok("0x"), gasUsed: "0xc350" } : ok(word(i === 4 ? 10n ** 21n : 0)))) }],
        eth_sendRawTransaction: ([tx]) => (sent.push(tx), onSend?.(), keccak256(tx)),
        eth_getTransactionReceipt: ([h]) => ({ transactionHash: h, status: "0x1", blockNumber: hex(100), blockHash: word(1), transactionIndex: "0x0", from: TO, to: PEPE, gasUsed: "0xc350", cumulativeGasUsed: "0xc350", effectiveGasPrice: hex(1_000_000), logs: [], logsBloom: `0x${"0".repeat(512)}`, type: "0x2", contractAddress: null }),
      };
      let out;
      try {
        out = { jsonrpc: "2.0", id: j.id, result: results[j.method]?.(j.params) };
        if (out.result === undefined) out = { jsonrpc: "2.0", id: j.id, error: { code: -32601, message: `method ${j.method} not found` } };
      } catch (err) {
        out = { jsonrpc: "2.0", id: j.id, error: { code: 3, message: String(err.message) } };
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.closeAllConnections?.() ?? server?.close());

let last = null; // the child started last, for the crash case
function run(home, args, { authority = "on" } = {}) {
  const env = { ...process.env, SATO_AGENT_HOME: home, SATO_AGENT_BASE_RPC: url, SATO_AGENT_MCP_URL: "http://127.0.0.1:9/api/mcp", SATO_AGENT_AUTHORITY: authority };
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [BIN, ...args], { env });
    last = p;
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (status, signal) => resolve({ status, signal, stdout, stderr }));
  });
}
const json = (r) => JSON.parse(r.stdout);
const send = (amount, ...more) => ["send", "--chain", "base", "--to", TO, "--amount", amount, "--skip-check", ...more];
async function agent(extra = [], options) {
  const home = freshHome();
  assert.equal((await run(home, ["init"], options)).status, 0);
  const set = await run(home, ["policy", "set", "--chains", "base", "--per-tx", "70", "--per-day", "100", "--approval", "auto", ...extra], options);
  assert.equal(set.status, 0, set.stderr);
  return home;
}
const journal = (home) => readFileSync(join(home, "authority", "journal.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("off (the default): a send has a job id, the same id is never sent twice, and no authority file is made", async () => {
  const home = await agent([], { authority: "" });
  const before = sent.length;
  const first = await run(home, send("1", "--job-id", "off-1", "--json"), { authority: "" });
  assert.equal(first.status, 0, first.stderr + first.stdout);
  assert.equal(json(first).job_id, "off-1");
  const again = await run(home, send("1", "--job-id", "off-1", "--json"), { authority: "" });
  assert.equal(again.status, 0, again.stderr + again.stdout);
  assert.deepEqual([json(again).existing, json(again).job.state], [true, "settled"]);
  const other = await run(home, send("2", "--job-id", "off-1", "--json"), { authority: "" });
  assert.equal(other.status, 3);
  assert.equal(json(other).refused[0].rule, "job_conflict");
  assert.equal(sent.length, before + 1);
  const made = await run(home, send("1"), { authority: "" });
  assert.equal(made.status, 0, made.stderr);
  assert.match(made.stdout, /Job: job_[0-9a-f]{16}/);
  const list = await run(home, ["jobs", "--json"], { authority: "" });
  assert.equal(json(list).jobs.length, 2);
  assert.match((await run(home, ["job", "off-1"], { authority: "" })).stdout, /off-1 {2}settled {2}send {2}base/);
  assert.equal(existsSync(join(home, "authority")), false);
  assert.equal(existsSync(join(home, "authority-shadow.jsonl")), false);
  assert.equal((await run(home, send("1", "--job-id", "no spaces"), { authority: "" })).status, 2);
  assert.equal((await run(home, ["balance", "--job-id", "x"], { authority: "" })).status, 2);
});

test("on: a send is reserved, dispatched and settled; a replay is `existing`, other terms are a conflict", async () => {
  const home = await agent();
  const before = sent.length;
  const first = await run(home, send("60", "--job-id", "a-1", "--json"));
  assert.equal(first.status, 0, first.stderr + first.stdout);
  const again = await run(home, send("60", "--job-id", "a-1", "--json"));
  assert.equal(again.status, 0, again.stderr + again.stdout);
  assert.equal(json(again).existing, true);
  const other = await run(home, send("5", "--job-id", "a-1", "--json"));
  assert.equal(other.status, 3);
  assert.equal(json(other).refused[0].rule, "job_conflict");
  assert.equal(sent.length, before + 1);
  const job = json(await run(home, ["job", "a-1", "--json"])).job;
  assert.deepEqual([job.state, job.in_authority, job.terms.usd], ["settled", true, 60]);
  assert.ok(journal(home).length >= 3);
});

test("on: two processes, 60 and 60 under 100 a day: one sends, the other is refused", async () => {
  const home = await agent();
  const before = sent.length;
  const both = await Promise.all(["p-1", "p-2"].map((id) => run(home, send("60", "--job-id", id, "--json"))));
  assert.deepEqual(both.map((r) => r.status).sort(), [0, 3], both.map((r) => r.stdout + r.stderr).join("\n"));
  assert.equal(sent.length, before + 1);
});

test("on: killed after submission and before recording: held, not sent again; the owner's cleared hold stops counting in both", async () => {
  const home = await agent();
  const before = sent.length;
  onSend = () => last.kill("SIGKILL");
  const dead = await run(home, send("60", "--job-id", "c-1"));
  onSend = null;
  assert.equal(dead.signal, "SIGKILL", dead.stderr);
  const shown = json(await run(home, ["job", "c-1", "--json"])).job;
  assert.equal(shown.state, "held", JSON.stringify(shown));
  const replay = await run(home, send("60", "--job-id", "c-1", "--json"));
  assert.equal(replay.status, 4, replay.stdout + replay.stderr);
  assert.equal(json(replay).existing, true);
  assert.equal(sent.length, before + 1);
  assert.deepEqual(json(await run(home, ["holds", "--json"])).holds.map((h) => [h.job_id, h.usd]), [["c-1", 60]]);
  const asked = await run(home, ["holds", "clear", "c-1"]);
  assert.equal(asked.status, 5, asked.stderr);
  assert.match(asked.stdout, /does not prove the spend failed/);
  const code = /--approve ([0-9a-f]{8})/.exec(asked.stderr)[1];
  const cleared = await run(home, ["holds", "clear", "c-1", "--approve", code]);
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.deepEqual(json(await run(home, ["holds", "--json"])).holds, []);
  // The owner released it, in the ledger too: the same job id is still not sent again, a new one has the room.
  rmSync(join(home, "base-nonce.lock"), { force: true }); // the killed run's lock, which goes stale after 2 minutes
  const same = await run(home, send("60", "--job-id", "c-1", "--json"));
  assert.notEqual(same.status, 0, same.stdout + same.stderr);
  assert.equal(sent.length, before + 1);
  const next = await run(home, send("60", "--job-id", "c-2", "--json"));
  assert.equal(next.status, 0, next.stdout + next.stderr);
  assert.equal(sent.length, before + 2);
  const report = json(await run(home, ["authority", "shadow-report", "--json"])).shadow_report;
  assert.equal(report.disagree, 0, JSON.stringify(report));
});

test("a send made with the switch off keeps its job id when the authority takes over the history", async () => {
  const home = await agent([], { authority: "" });
  assert.equal((await run(home, send("2", "--job-id", "old-1"), { authority: "" })).status, 0);
  assert.equal((await run(home, send("1", "--job-id", "new-1"))).status, 0);
  const list = json(await run(home, ["jobs", "--json"])).jobs;
  assert.deepEqual(list.map((j) => [j.job_id, j.in_authority, j.state]), [["new-1", true, "settled"], ["old-1", true, "settled"]]);
});

test("on: the stop refuses", async () => {
  const home = await agent();
  const before = sent.length;
  assert.equal((await run(home, ["stop"])).status, 0);
  const r = await run(home, send("1", "--json"));
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.equal(sent.length, before);
});

test("on: a token with no price takes the owner's approval once for that send; the next identical send takes its own", async () => {
  const home = await agent();
  const before = sent.length;
  const args = send("1000", "--asset", PEPE);
  const asked = await run(home, args);
  assert.equal(asked.status, 5, asked.stderr);
  const code = /--approve ([0-9a-f]{8})/.exec(asked.stderr)[1];
  const done = await run(home, [...args, "--approve", code]);
  assert.equal(done.status, 0, done.stderr);
  assert.equal(sent.length, before + 1);
  const second = await run(home, args);
  assert.equal(second.status, 5, second.stderr);
  assert.equal(sent.length, before + 1);
  const [job] = json(await run(home, ["jobs", "--json"])).jobs;
  assert.equal(job.grant_exception.by, "owner_approval");
});

test("on: a standing unit cap needs no approval, up to its 24 hours", async () => {
  const unit = 10n ** 18n;
  const home = await agent(["--unit-cap", `base:${PEPE}:${1000n * unit}:${1500n * unit}`]);
  const before = sent.length;
  const first = await run(home, send("1000", "--asset", PEPE));
  assert.equal(first.status, 0, first.stderr + first.stdout);
  assert.equal(sent.length, before + 1);
  // 1,000 of 1,500 are used: the cap no longer covers another 1,000, so it is the owner's per-send approval again.
  const over = await run(home, send("1000", "--asset", PEPE));
  assert.equal(over.status, 5, over.stderr);
  assert.equal(sent.length, before + 1);
});

test("shadow: an approved send of a token with no price reaches the authority with the same one-time exception", async () => {
  const home = await agent([], { authority: "shadow" });
  const before = sent.length;
  const args = send("1000", "--asset", PEPE);
  const asked = await run(home, args, { authority: "shadow" });
  assert.equal(asked.status, 5, asked.stderr);
  const code = /--approve ([0-9a-f]{8})/.exec(asked.stderr)[1];
  const done = await run(home, [...args, "--approve", code], { authority: "shadow" });
  assert.equal(done.status, 0, done.stderr);
  assert.equal(sent.length, before + 1);
  const report = json(await run(home, ["authority", "shadow-report", "--json"], { authority: "shadow" })).shadow_report;
  assert.deepEqual([report.by_command.send.agree, report.disagree], [1, 0], JSON.stringify(report));
});

test("--skip-check is part of the request: the same job id without it is another request", async () => {
  const home = await agent([], { authority: "" });
  const before = sent.length;
  const first = await run(home, send("1", "--job-id", "s-1", "--json"), { authority: "" });
  assert.equal(first.status, 0, first.stderr + first.stdout);
  const without = await run(home, send("1", "--job-id", "s-1", "--json").filter((a) => a !== "--skip-check"), { authority: "" });
  assert.equal(without.status, 3, without.stdout + without.stderr);
  assert.equal(json(without).refused[0].rule, "job_conflict");
  assert.equal(sent.length, before + 1);
});

test("shadow: a refusal made before the reservation is logged and the command is unchanged", async () => {
  const home = await agent([], { authority: "shadow" });
  const r = await run(home, send("80", "--json"), { authority: "shadow" });
  assert.equal(r.status, 3, r.stdout + r.stderr);
  const report = json(await run(home, ["authority", "shadow-report", "--json"], { authority: "shadow" })).shadow_report;
  assert.equal(report.by_command.send.agree, 1, JSON.stringify(report));
});

test("shadow: a refusal before the reservation is compared over what the 24 hours already hold", async () => {
  const home = await agent([], { authority: "shadow" });
  const first = await run(home, send("60", "--json"), { authority: "shadow" });
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const second = await run(home, send("60", "--json"), { authority: "shadow" });
  assert.equal(second.status, 3, second.stdout + second.stderr);
  const report = json(await run(home, ["authority", "shadow-report", "--json"], { authority: "shadow" })).shadow_report;
  assert.deepEqual([report.by_command.send.agree, report.disagree], [2, 0], JSON.stringify(report));
});
