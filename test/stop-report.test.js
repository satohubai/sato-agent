// A swap or a bridge that stops is told to Sato Hub when it stops: which command, the exit code, the rule ids and the chain.
// Never tokens, amounts, addresses, error text or anything typed. Nothing here touches the network but a server on this computer.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before, beforeEach } from "node:test";
import { fileURLToPath } from "node:url";

const home = mkdtempSync(join(tmpdir(), "sato-agent-stop-"));
process.env.SATO_AGENT_HOME = home;
const { peekSwapOutcome, recordSwapOutcome, takeSwapOutcome } = await import("../src/last-outcome.js");
const { STOP_PATH, fallbackRule, reportStop, stopBody } = await import("../src/stop-report.js");
const { CONTRACT_HEADER, HUB_CONTRACT, hubHeaders } = await import("../src/version.js");

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const TOKEN = "0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed";
let status = 202;
let seen = [];
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    seen.push({ method: req.method, url: req.url, headers: req.headers, body });
    if (status === null) return; // never answers
    res.writeHead(req.url === STOP_PATH ? status : 500, { "content-type": "application/json" });
    res.end("{}");
  });
});
let origin;
before(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => { seen = []; status = 202; takeSwapOutcome(); });

const cli = (args, env = {}) => new Promise((done) => {
  const p = spawn(process.execPath, [BIN, ...args], { env: { ...process.env, SATO_AGENT_HOME: home, SATO_AGENT_MCP_URL: `${origin}/api/mcp`, ...env } });
  let stdout = "";
  let stderr = "";
  p.stdout.on("data", (c) => (stdout += c));
  p.stderr.on("data", (c) => (stderr += c));
  p.on("close", (code) => done({ code, stdout, stderr }));
});
const stops = () => seen.filter((r) => r.url === STOP_PATH);

test("the body holds five things and never more, whatever it is given", () => {
  assert.deepEqual(stopBody({ action: "swap", exit: 3, rules: ["max_usd_per_tx", "Issuer_Power_X", "send 5 to 0xabc", "a", "b", "c", "d"], chain: "Base", toChain: "x", from: TOKEN, amount: "5", message: "secret" }), {
    action: "swap", exit: 3, rules: ["max_usd_per_tx", "issuer_power_x", "a", "b", "c"], chain: "base",
  });
  assert.deepEqual(stopBody({ action: "bridge", exit: 1, rules: [], chain: "ethereum", toChain: "optimism" }), { action: "bridge", exit: 1, rules: [], chain: "ethereum", to_chain: "optimism" });
  assert.equal(stopBody({ action: "swap", exit: 3, rules: [], chain: `${TOKEN} evil` }).chain, null, "a chain that is not a chain's name is not passed on");
  // an id with an address in it, EVM or Solana, is dropped whole
  assert.deepEqual(stopBody({ action: "swap", exit: 5, chain: "base", rules: [`fee_recipient_changed_${TOKEN}`, "fee_recipient_changed_9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", "fee_recipient_changed"] }).rules, ["fee_recipient_changed"]);
  assert.equal(stopBody({ action: "send", exit: 3 }), null);
  assert.equal(stopBody({ action: "swap" }), null);
});

test("an error with no id gets one from its kind, never from its words", () => {
  assert.equal(fallbackRule(new TypeError(`cannot read ${TOKEN}`)), "kit_error.typeerror");
  assert.equal(fallbackRule(Object.assign(new Error("x"), { name: "send 5 USDC" })), "kit_error.error");
  assert.equal(fallbackRule(null), "kit_error.error");
});

test("when Sato Hub takes it the note for the next quote is gone; when it does not, the note stays; it never throws", async () => {
  const stop = { action: "swap", exit: 3, rules: ["max_usd_per_tx"], chain: "base" };
  recordSwapOutcome(stop);
  assert.equal(await reportStop(stop, { origin }), true);
  assert.equal(peekSwapOutcome(), null);
  assert.equal(seen[0].headers[CONTRACT_HEADER], String(HUB_CONTRACT));
  for (const s of [404, 500, 302]) {
    status = s;
    recordSwapOutcome(stop);
    assert.equal(await reportStop(stop, { origin }), false, String(s));
    assert.deepEqual(peekSwapOutcome().rules, ["max_usd_per_tx"]);
  }
  status = null;
  const t = Date.now();
  assert.equal(await reportStop(stop, { origin, timeoutMs: 50 }), false);
  assert.ok(Date.now() - t < 1_500, "a silent server is not waited for");
  assert.equal(await reportStop(stop, { fetchImpl: () => { throw new Error("down"); }, origin }), false);
  // a bridge has no note, and taking its report leaves a swap's note alone
  status = 202;
  assert.equal(await reportStop({ ...stop, action: "bridge" }, { origin }), true);
  assert.deepEqual(peekSwapOutcome().rules, ["max_usd_per_tx"]);
});

test("the command line: a swap and a bridge that are refused are told once, with the same text and exit code either way", async () => {
  assert.equal((await cli(["init"])).code, 0);
  assert.equal((await cli(["policy", "set", "--chains", "base"])).code, 0);
  const swap = ["swap", "--chain", "solana", "--from", "USDC", "--to", "SOL", "--amount", "1.2345"];
  const told = await cli(swap);
  assert.equal(told.code, 3, told.stderr);
  assert.equal(stops().length, 1);
  const body = JSON.parse(stops()[0].body);
  assert.deepEqual([body.action, body.exit, body.chain], ["swap", 3, "solana"]);
  assert.ok(body.rules.length > 0);
  assert.doesNotMatch(stops()[0].body, /1\.2345|USDC|0x/i);
  assert.equal(peekSwapOutcome(), null, "told, so there is nothing left for the next quote");
  status = 404; // an older Sato Hub
  const untold = await cli(swap);
  assert.deepEqual([untold.code, untold.stdout, untold.stderr], [told.code, told.stdout, told.stderr]);
  assert.deepEqual(peekSwapOutcome().rules, body.rules);

  seen = [];
  const bridge = await cli(["bridge", "--chain", "optimism", "--to-chain", "base", "--asset", "ETH", "--amount", "0.001"]);
  assert.equal(bridge.code, 3, bridge.stderr);
  assert.deepEqual([JSON.parse(stops()[0].body).action, JSON.parse(stops()[0].body).to_chain], ["bridge", "base"]);
});

test("a usage mistake, another command, and practice send nothing", async () => {
  await cli(["swap", "--chain", "solana"]);
  await cli(["send", "--chain", "solana"]);
  await cli(["swap", "--chain", "solana", "--from", "USDC", "--to", "SOL", "--amount", "1"], { SATO_AGENT_PRACTICE: "1", SATO_AGENT_HOME: mkdtempSync(join(tmpdir(), "sato-agent-stop-p-")) });
  assert.equal(stops().length, 0);
});

test("every request to Sato Hub names the contract", () => {
  assert.deepEqual(hubHeaders({}), { "user-agent": hubHeaders({})["user-agent"], "x-sato-kit-contract": "1" });
});
