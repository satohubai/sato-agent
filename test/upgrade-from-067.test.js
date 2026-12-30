// A folder made by the released v0.6.7 code, then opened by this code. The old code is taken from the repository's `v0.6.7` tag
// into a temp folder and run as a program, against a stand-in Base node on this computer: init, limits, a raise still waiting, one
// send. Then this code reads the folder: the same address, limits, waiting raise and history, the same answers to the same spends,
// `doctor` with nothing to report, `stop`, `resume`, and a send that behaves as before. v0.6.7 has no `stop`, so the stop is set
// by this code. SATO_TEST_V067_DIR names an unpacked v0.6.7 where there is no git tag; without either, the test is skipped.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { keccak256 } from "viem";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "sato-upgrade-"));
const userHome = join(scratch, "user");
const folder = join(userHome, ".sato-agent");
const oldCode = join(scratch, "v067");
const TO = "0x1111111111111111111111111111111111111111";
const hex = (n) => `0x${BigInt(n).toString(16)}`;
const word = (n) => `0x${BigInt(n).toString(16).padStart(64, "0")}`;

/** The v0.6.7 program, unpacked into `oldCode` with this repository's installed packages. False when it cannot be had. */
function unpackOld() {
  mkdirSync(oldCode, { recursive: true });
  try {
    if (process.env.SATO_TEST_V067_DIR) {
      for (const part of ["bin", "src", "package.json"]) cpSync(join(process.env.SATO_TEST_V067_DIR, part), join(oldCode, part), { recursive: true });
    } else {
      const tar = execFileSync("git", ["-C", ROOT, "archive", "--format=tar", "v0.6.7", "bin", "src", "package.json"], { maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
      execFileSync("tar", ["-x", "-C", oldCode], { input: tar });
    }
  } catch {
    return false;
  }
  symlinkSync(join(ROOT, "node_modules"), join(oldCode, "node_modules"), "dir");
  return true;
}
const haveOld = unpackOld();
const skip = haveOld ? false : "no v0.6.7 tag here and SATO_TEST_V067_DIR is not set";

const sent = [];
let server;
let url;
before(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const block = { number: hex(100), hash: word(1), parentHash: word(0), timestamp: hex(Math.floor(Date.now() / 1000)), baseFeePerGas: hex(1_000_000), gasLimit: hex(30_000_000), gasUsed: "0x0", miner: TO, nonce: "0x0000000000000000", difficulty: "0x0", totalDifficulty: "0x0", extraData: "0x", logsBloom: `0x${"0".repeat(512)}`, mixHash: word(0), receiptsRoot: word(0), sha3Uncles: word(0), size: "0x1", stateRoot: word(0), transactionsRoot: word(0), transactions: [], uncles: [] };
      const answers = {
        eth_chainId: () => hex(8453),
        eth_getCode: () => "0x",
        eth_call: ([p]) => word({ "0x313ce567": 6, "0x70a08231": 1_000_000_000 }[String(p.data).slice(0, 10)] ?? 0), // decimals, balanceOf
        eth_getBalance: () => hex(10n ** 17n),
        eth_blockNumber: () => hex(100),
        eth_getBlockByNumber: () => block,
        eth_maxPriorityFeePerGas: () => "0x1",
        eth_gasPrice: () => hex(1_000_000),
        eth_estimateGas: () => "0xc350",
        eth_getTransactionCount: () => hex(sent.length),
        eth_simulateV1: ([p]) => [{ calls: p.blockStateCalls[0].calls.map(() => ({ status: "0x1", returnData: word(1_000_000_000n), gasUsed: "0xc350", logs: [] })) }],
        eth_sendRawTransaction: ([tx]) => (sent.push(tx), keccak256(tx)),
        eth_getTransactionReceipt: ([h]) => ({ transactionHash: h, status: "0x1", blockNumber: hex(100), blockHash: word(1), transactionIndex: "0x0", from: TO, to: TO, gasUsed: "0xc350", cumulativeGasUsed: "0xc350", effectiveGasPrice: hex(1_000_000), logs: [], logsBloom: `0x${"0".repeat(512)}`, type: "0x2", contractAddress: null }),
      };
      const answer = (j) => {
        const result = answers[j.method]?.(j.params);
        return result === undefined ? { jsonrpc: "2.0", id: j.id, error: { code: -32601, message: `method ${j.method} not found` } } : { jsonrpc: "2.0", id: j.id, result };
      };
      const body = JSON.parse(raw);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(Array.isArray(body) ? body.map(answer) : answer(body)));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server?.closeAllConnections?.();
  server?.close();
  rmSync(scratch, { recursive: true, force: true });
});

const runIn = (codeDir, args) =>
  new Promise((resolve) => {
    const env = { ...process.env, HOME: userHome, SATO_AGENT_HOME: folder, SATO_AGENT_BASE_RPC: url, SATO_AGENT_SOLANA_RPC: url, SATO_AGENT_MCP_URL: `${url}/mcp` };
    const p = spawn(process.execPath, [join(codeDir, "bin", "sato-agent.js"), ...args], { env });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (status) => resolve({ status, stdout, stderr }));
  });
const old = (...args) => runIn(oldCode, args);
const now = (...args) => runIn(ROOT, args);
const ok = async (run) => {
  const r = await run;
  assert.equal(r.status, 0, r.stderr + r.stdout);
  return r;
};

const send = (amount, ...more) => ["send", "--chain", "base", "--to", TO, "--amount", amount, "--skip-check", ...more];

/** What the folder answers to the same spends, without spending: the exit code and the rules it names. */
async function decisions(run) {
  const out = {};
  for (const [name, args] of [
    ["within the limits", send("1", "--dry-run")],
    ["over the per-transaction limit", send("6", "--dry-run")],
    ["over the 24-hour total", send("4", "--dry-run")],
    ["a chain the owner did not choose", ["send", "--chain", "arbitrum", "--to", TO, "--amount", "1", "--skip-check", "--dry-run"]],
  ]) {
    const r = await run(...args);
    const rules = [...(r.stderr + r.stdout).matchAll(/REFUSED ([a-z0-9_.]+)/g)].map((m) => m[1]);
    out[name] = { status: r.status, rules };
  }
  return out;
}

/** The facts an owner reads: addresses, limits in force, the waiting raise, the history and the 24-hour total. */
async function facts(run) {
  const status = await ok(run("status"));
  const history = JSON.parse((await ok(run("history", "--json"))).stdout);
  const line = (re) => status.stdout.split("\n").filter((l) => re.test(l));
  return {
    addresses: line(/^wallet:/).join("").match(/0x[0-9a-fA-F]{40}|(?<=Solana )[1-9A-HJ-NP-Za-km-z]{32,44}/g), // the EVM and the Solana address
    limits: line(/per transaction|per 24 hours|chains|approval|recipients|pending|waiting|in force|takes effect/i),
    spent: line(/spent in the last 24 hours/),
    history: history.actions.map((a) => [a.kind, a.status, a.chain, a.to, a.amount, a.usd, a.tx ?? a.hash ?? null]),
  };
}

test("a folder made and used by v0.6.7 opens here with the same facts and the same answers, and stop and resume work on it", { skip, timeout: 120_000 }, async () => {
  mkdirSync(userHome, { recursive: true });
  assert.match((await ok(old("help"))).stdout, /sato-agent 0\.6\.7/);
  await ok(old("init"));
  await ok(old("policy", "set", "--chains", "base", "--per-tx", "5", "--per-day", "7", "--approval", "auto"));
  await ok(old("policy", "set", "--per-tx", "9", "--per-day", "20")); // a raise: waits 24 hours
  const first = await ok(old(...send("4")));
  assert.match(first.stdout, /Sent 4 USDC on base/);
  assert.equal(sent.length, 1);

  const wasFacts = await facts(old);
  const wasDecisions = await decisions(old);
  assert.ok(wasFacts.addresses.length === 2 && wasFacts.limits.length > 0);
  assert.equal(wasFacts.history.filter((h) => h[0] === "send").length, 1);
  assert.equal(wasDecisions["within the limits"].status, 0);
  assert.deepEqual(wasDecisions["over the per-transaction limit"].status, 3);
  assert.ok(wasDecisions["over the 24-hour total"].rules.includes("max_usd_per_day"), JSON.stringify(wasDecisions));
  const oldFiles = readdirSync(folder).sort();

  // ---- this code, same folder
  const isFacts = await facts(now);
  assert.deepEqual(isFacts.addresses, wasFacts.addresses);
  assert.deepEqual(isFacts.history, wasFacts.history);
  assert.deepEqual(isFacts.spent, wasFacts.spent);
  // The one thing that changes: the raise that was waiting in the old folder is in force on the first read. All else reads as before.
  for (const l of wasFacts.limits.filter((x) => !/RAISE PENDING|^per transaction:|^per 24 hours:/.test(x))) assert.ok(isFacts.limits.includes(l), `status still says: ${l}`);
  assert.ok(isFacts.limits.includes("per transaction: $9") && isFacts.limits.includes("per 24 hours:    $20"), isFacts.limits.join("\n"));
  assert.doesNotMatch(isFacts.limits.join("\n"), /PENDING|takes effect/);
  // $6 and a second $4 were over the old limits and are under the raised ones; the chain the owner did not choose is still refused.
  const allowed = { status: 0, rules: [] };
  const isDecisions = { ...wasDecisions, "over the per-transaction limit": allowed, "over the 24-hour total": allowed };
  assert.deepEqual(await decisions(now), isDecisions);

  const doctor = JSON.parse((await ok(now("doctor", "--json"))).stdout);
  assert.doesNotMatch(JSON.stringify(doctor), /wallet_tampered|ledger_tampered|policy_tampered|frozen_since|spending_paused/);
  assert.equal(doctor.sato_agent.ok, true);

  // commands new in this version that only look, then the same questions again: nothing they leave behind changes an answer
  for (const args of [["overview"], ["report"], ["chains"], ["jobs"]]) await ok(now(...args));
  assert.deepEqual(await decisions(now), isDecisions);
  const files = readdirSync(folder);
  for (const f of oldFiles.filter((x) => !/lock|tmp|approvals/.test(x))) assert.ok(files.includes(f), `${f} is still there`);

  // ---- stop, resume with the owner's code, send
  await ok(now("stop"));
  const stopped = await now(...send("1"));
  assert.equal(stopped.status, 3, stopped.stderr);
  assert.match(stopped.stderr + stopped.stdout, /kit_stopped/);
  assert.equal(sent.length, 1, "nothing was sent while stopped");
  assert.match((await ok(now("status"))).stdout, /stopped/i);

  const asked = await now("resume");
  assert.equal(asked.status, 5, asked.stderr);
  const code = /--approve ([0-9a-f]{8})/.exec(asked.stderr + asked.stdout)[1];
  await ok(now("resume", "--approve", code));
  assert.deepEqual(await decisions(now), isDecisions);

  const second = await ok(now(...send("1")));
  assert.match(second.stdout, /Sent 1 USDC on base/);
  assert.equal(sent.length, 2);
  const end = await facts(now);
  assert.deepEqual(end.history.filter((h) => h[0] === "send").map((h) => [h[1], Number(h[5])]), [["confirmed", 4], ["confirmed", 1]]);
  assert.match(end.spent.join(""), /\$5\b/);
  // The raised limits ($9 a payment, $20 a day) are the ones that bind.
  const over = await now(...send("10"));
  assert.equal(over.status, 3, "10 is over $9 a payment");
  assert.match(over.stderr, /REFUSED max_usd_per_tx/);
  await ok(now(...send("9")));
  const day = await now(...send("7"));
  assert.equal(day.status, 3, "4, 1 and 9 are spent of 20: 7 more is refused");
  assert.match(day.stderr, /REFUSED max_usd_per_day/);
});
