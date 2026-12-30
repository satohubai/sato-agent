// Practice mode (docs/practice.md): a separate folder with a throwaway wallet, play money and a simulated network. These tests
// hold it to its two promises: nothing that writes to a real network leaves a practice session, and a practice wallet's key is
// never used outside practice (nor a real one inside it). The CLI runs as its own process with a spy under its transport.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { getBase58Decoder } from "@solana/kit";
import { freshHome } from "./helpers.js";

freshHome();
const { assertPracticeRequest, HUB_READS } = await import("../src/practice/guard.js");
const { COVERAGE } = await import("../src/hub/coverage.js");

const root = fileURLToPath(new URL("..", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "sato-practice-"));
const base = join(scratch, "home");
const spyLog = join(scratch, "spy.jsonl");
const TO = "0x1111111111111111111111111111111111111111";
const SOL_TO = getBase58Decoder().decode(generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).subarray(-32));
let server;
let origin;
let paid = 0;

/** One CLI run with the spy under it. `folder`: the kit's home; `practice` false leaves the flag off. */
function cli(args, { folder = base, env = {} } = {}) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("SATO_")));
  return new Promise((resolve) => {
    execFile(process.execPath, ["--import", "./test/stubs/practice-spy.mjs", "bin/sato-agent.js", ...args], { cwd: root, env: { ...clean, HOME: scratch, SATO_AGENT_HOME: folder, SATO_AGENT_KEYSTORE: "file", SATO_AGENT_APPROVAL_WAIT: "0", PRACTICE_SPY_LOG: spyLog, ...env }, timeout: 60_000 }, (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout, stderr, text: stdout + stderr }));
  });
}
const json = async (args, options) => {
  const r = await cli([...args, "--json"], options);
  return { ...r, doc: JSON.parse(r.stdout) };
};
const spied = () => (existsSync(spyLog) ? readFileSync(spyLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

before(async () => {
  server = createServer((req, res) => {
    const accepts = [{ scheme: "exact", network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount: "10000", payTo: TO, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }];
    const sig = req.headers["payment-signature"];
    if (!sig) {
      res.writeHead(402, { "PAYMENT-REQUIRED": encodePaymentRequiredHeader({ x402Version: 2, resource: { url: `${origin}${req.url}` }, accepts }) });
      return res.end("{}");
    }
    paid += 1;
    const from = decodePaymentSignatureHeader(sig).payload.authorization.from;
    res.writeHead(200, { "content-type": "application/json", "PAYMENT-RESPONSE": encodePaymentResponseHeader({ success: true, transaction: `0x${"ab".repeat(32)}`, network: "eip155:8453", payer: from }) });
    res.end(JSON.stringify({ data: "paid practice content" }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  rmSync(scratch, { recursive: true, force: true });
});

test("the request guard refuses every write to a real network and allows only plain reads", async () => {
  process.env.SATO_AGENT_PRACTICE = "1";
  try {
    const rpc = (method) => ({ method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] }) });
    const hub = (name) => ({ method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }) });
    for (const [url, init] of [
      ["https://mainnet.base.org", rpc("eth_sendRawTransaction")],
      ["http://127.0.0.1:8545", rpc("eth_sendRawTransaction")],
      ["https://api.mainnet-beta.solana.com", rpc("sendTransaction")],
      ["https://relay.example/bundle", rpc("eth_sendBundle")],
      ["https://api.hyperliquid.xyz/exchange", { method: "POST", body: "{}" }],
      ["http://127.0.0.1:9/exchange", { method: "POST", body: "{}" }],
      ["https://api.bitrefill.com/v2/invoices", { method: "POST", body: "{}" }],
      ["https://api.coinbase.com/api/v3/brokerage/orders", { method: "POST", body: "{}" }],
      ["https://seller.example/paid", { method: "GET", headers: { "payment-signature": "x" } }],
      ["https://satohub.ai/api/mcp", hub("onchain_agent_join_passport")],
      ["https://satohub.ai/api/mcp", hub("onchain_agent_route_swap")],
      ["https://satohub.ai/api/route/settle", { method: "POST", body: "{}" }],
      ["https://satohub.ai/api/mcp", { method: "POST", body: new Uint8Array([1]) }],
    ]) {
      await assert.rejects(async () => assertPracticeRequest(url, init), (e) => e.refusals?.[0]?.rule === "practice_no_real_network", url);
    }
    await assertPracticeRequest("https://satohub.ai/api/mcp", hub("onchain_agent_search_resources"));
    await assertPracticeRequest("http://127.0.0.1:4000/paid", { method: "GET" });
  } finally {
    delete process.env.SATO_AGENT_PRACTICE;
  }
});

test("every Sato Hub tool the kit's source names is on the practice guard's read list, and no write tool is", () => {
  const src = fileURLToPath(new URL("../src", import.meta.url));
  const named = new Set();
  for (const file of readdirSync(src, { recursive: true }).filter((f) => String(f).endsWith(".js"))) {
    for (const [, tool] of readFileSync(join(src, String(file)), "utf8").matchAll(/["'](onchain_agent_[a-z0-9_]+)["']/g)) named.add(tool);
  }
  const writes = Object.keys(COVERAGE).filter((t) => COVERAGE[t] === "excluded: write");
  const reads = [...named].filter((t) => !writes.includes(t));
  assert.ok(reads.includes("onchain_agent_get_metrics"), "the search over the source found the tools");
  assert.deepEqual(reads.filter((t) => !HUB_READS.includes(t)), [], "a read tool the kit calls is missing from the guard");
  assert.deepEqual(HUB_READS.filter((t) => writes.includes(t)), []);
});

test("--practice is taken by every research topic", async () => {
  for (const words of [["market"], ["economy"]]) {
    // A stand-in Hub that only counts: the command must get past its own flags and ask it.
    let asked = 0;
    const hub = createServer((req, res) => ((asked += 1), res.writeHead(500), res.end()));
    await new Promise((r) => hub.listen(0, "127.0.0.1", r));
    try {
      const r = await cli(["research", ...words, "--practice"], { env: { SATO_AGENT_MCP_URL: `http://127.0.0.1:${hub.address().port}/api/mcp` } });
      assert.notEqual(r.code, 2, r.text);
      assert.equal(asked, 1, r.text);
    } finally {
      hub.close();
    }
  }
});

test("the MCP action tools, turned off, come back on at once after the owner's approval, in a practice folder and a real one", async () => {
  for (const practice of [true, false]) {
    const folder = join(scratch, practice ? "actions-practice" : "actions-real");
    const flag = practice ? ["--practice"] : [];
    assert.equal((await cli([...(practice ? ["practice", "start"] : ["init"])], { folder })).code, 0);
    let r = await cli(["policy", "set", "--chains", "base", "--per-tx", "1", "--per-day", "2", "--approval", "auto", "--check-gate", "off", ...flag], { folder });
    if (r.code === 5) r = await cli(["policy", "set", "--chains", "base", "--per-tx", "1", "--per-day", "2", "--approval", "auto", "--check-gate", "off", "--approve", /--approve ([0-9a-f]{8})/.exec(r.stderr)[1], ...flag], { folder });
    assert.equal(r.code, 0, r.text);
    r = await cli(["mcp", "actions", "off", ...flag], { folder });
    assert.equal(r.code, 0, r.text);
    r = await cli(["mcp", "actions", "on", ...flag], { folder });
    assert.equal(r.code, 5, r.text);
    r = await cli(["mcp", "actions", "on", "--approve", /--approve ([0-9a-f]{8})/.exec(r.stderr)[1], "--json", ...flag], { folder });
    assert.equal(r.code, 0, r.text);
    const state = JSON.parse(r.stdout);
    assert.equal(state.on ?? state.actions?.on, true, r.stdout);
    assert.ok(!(state.waiting_until ?? state.actions?.waiting_until), r.stdout);
  }
});

test("`mcp actions on --practice` in a folder with a real wallet still needs the owner's approval", async () => {
  // `--practice` uses the folder's `practice/`. Here that folder was made by a plain run, so the wallet sealed into it is a real one.
  const base = join(scratch, "actions-real-with-flag");
  const real = join(base, "practice");
  assert.equal((await cli(["init"], { folder: real })).code, 0);
  assert.notEqual(JSON.parse(readFileSync(join(real, "wallet.json"), "utf8")).practice, true, "the wallet is a real one, not a practice one");
  const set = ["policy", "set", "--chains", "base", "--per-tx", "1", "--per-day", "2", "--approval", "auto", "--check-gate", "off"];
  let r = await cli(set, { folder: real });
  if (r.code === 5) r = await cli([...set, "--approve", /--approve ([0-9a-f]{8})/.exec(r.stderr)[1]], { folder: real });
  assert.equal(r.code, 0, r.text);
  const folder = base;
  r = await cli(["mcp", "actions", "off", "--practice"], { folder });
  assert.equal(r.code, 0, r.text);
  r = await cli(["mcp", "actions", "on", "--practice"], { folder });
  assert.equal(r.code, 5, r.text);
  const still = JSON.parse((await cli(["mcp", "actions", "--json"], { folder: real })).stdout);
  assert.equal(still.on ?? still.actions?.on, false, "asking changes nothing");
  r = await cli(["mcp", "actions", "on", "--practice", "--approve", /--approve ([0-9a-f]{8})/.exec(r.stderr)[1], "--json"], { folder });
  assert.equal(r.code, 0, r.text);
  const state = JSON.parse(r.stdout);
  assert.equal(state.on ?? state.actions?.on, true, r.stdout);
  // Read again without the flag, as the next session does: the same folder, the same answer.
  r = await cli(["mcp", "actions", "--json"], { folder: real });
  const later = JSON.parse(r.stdout);
  assert.equal(later.on ?? later.actions?.on, true, r.stdout);
});

test("a flagged practice swap asks like a real one, and its ledger row carries the warnings", async () => {
  const folder = join(scratch, "practice-warned");
  assert.equal((await cli(["practice", "start"], { folder })).code, 0);
  const swap = ["swap", "--practice", "--chain", "base", "--from", "USDC", "--to", "ETH", "--amount", "5", "--slippage-bps", "400"];
  let r = await cli(swap, { folder });
  assert.equal(r.code, 5, r.text);
  r = await cli([...swap, "--approve", /--approve ([0-9a-f]{8})/.exec(r.stderr)[1], "--json"], { folder });
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(JSON.parse(r.stdout).warnings.map((w) => w.code), ["slippage_over_300_bps"], "the public shape");
  const files = readdirSync(join(folder, "practice")).filter((f) => f.endsWith(".jsonl"));
  const rows = files.flatMap((f) => readFileSync(join(folder, "practice", f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
  const row = rows.map((x) => x.entry ?? x).find((x) => x.kind === "swap" && x.warnings);
  assert.deepEqual([row?.usd, row?.warnings.map((w) => [w.code, w.severity])], [5, [["slippage_over_300_bps", "caution"]]]);
});

test("a full practice session: send, swap, pay a local seller, perps refused; nothing leaves this computer", async () => {
  let r = await cli(["practice", "start"]);
  assert.equal(r.code, 0, r.text);
  assert.match(r.stdout, /Play money on a simulated network/);
  assert.deepEqual(readdirSync(base), ["practice"], "nothing is written outside the practice folder");
  assert.equal(JSON.parse(readFileSync(join(base, "practice", "wallet.json"), "utf8")).practice, true);

  for (const args of [
    ["send", "--chain", "base", "--to", TO, "--amount", "5"],
    ["send", "--chain", "base", "--asset", "ETH", "--to", TO, "--amount", "0.001"],
    ["send", "--chain", "bnb", "--to", TO, "--amount", "3"],
    ["send", "--chain", "ethereum", "--to", TO, "--amount", "4"],
    ["send", "--chain", "optimism", "--to", TO, "--amount", "4"],
    ["send", "--chain", "optimism", "--asset", "ETH", "--to", TO, "--amount", "0.001"],
    ["swap", "--chain", "base", "--from", "USDC", "--to", "ETH", "--amount", "20"],
    ["swap", "--chain", "arbitrum", "--from", "ETH", "--to", "USDC", "--amount", "0.002"],
    ["send", "--chain", "solana", "--to", SOL_TO, "--amount", "2"],
    ["send", "--chain", "solana", "--asset", "SOL", "--to", SOL_TO, "--amount", "0.01"],
    ["pay", `${origin}/paid`, "--chain", "base"],
  ]) {
    r = await cli([...args, "--practice"]);
    assert.equal(r.code, 0, `${args.join(" ")}\n${r.text}`);
    assert.match(r.text, /PRACTICE MODE/, args.join(" "));
  }
  assert.equal(paid, 1, "the local seller was paid with a practice signature");
  // A practice price is called that, never Chainlink's.
  const priced = await cli(["send", "--chain", "optimism", "--asset", "ETH", "--to", TO, "--amount", "0.001", "--dry-run", "--practice"]);
  assert.equal(priced.code, 0, priced.text);
  assert.match(priced.text, /\(ETH at \$2500\.00, practice price, /);
  assert.match(priced.text, /Network fee on Optimism: at most /);
  assert.match(priced.text, /with the L1 data fee \(0\.000000001 ETH\)/);
  assert.doesNotMatch(priced.text, /Chainlink/);

  for (const args of [["perps", "status"], ["join"], ["register"], ["bridge", "--from", "base"], ["swap", "--chain", "solana", "--from", "USDC", "--to", "SOL", "--amount", "5"], ["backup"]]) {
    r = await cli([...args, "--practice"]);
    assert.equal(r.code, 3, `${args.join(" ")}\n${r.text}`);
    assert.match(r.text, /practice_not_available/, args.join(" "));
  }

  // The balances moved, in the practice folder only.
  const { doc } = await json(["balance", "--practice"]);
  assert.equal(doc.practice, true);
  assert.equal(Number(doc.base.usdc), 975, "1000 - 5 sent - 20 swapped (the x402 payment is settled by a seller, not here)");
  assert.equal(doc.bnb.usdt, "997");
  assert.equal(doc.solana.usdc, "998");

  for (const args of [["status"], ["overview"], ["report"], ["history"]]) {
    r = await cli([...args, "--practice"]);
    assert.equal(r.code, 0, `${args.join(" ")}\n${r.text}`);
    assert.match(r.text, /PRACTICE/);
  }
  r = await cli(["report", "--practice", "--format", "md"]);
  assert.match(r.stdout, /# PRACTICE/);

  const rows = spied();
  assert.deepEqual(rows.filter((x) => x.kind === "socket"), [], "no socket to another computer");
  assert.deepEqual(rows.filter((x) => x.kind === "fetch" && !["127.0.0.1", "localhost"].includes(x.host)), [], "no request to another computer");
  assert.deepEqual(rows.filter((x) => /"(eth_send\w*|sendTransaction)"/.test(x.body) || /\/exchange$/.test(x.url)), [], "no write of any kind over HTTP");
});

test("a Solana x402 seller on this computer is paid in practice mode, in both protocol versions, with no request leaving", async () => {
  const feePayer = getBase58Decoder().decode(generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).subarray(-32));
  const mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const signature = getBase58Decoder().decode(new Uint8Array(64).fill(9));
  const offer = { scheme: "exact", asset: mint, payTo: SOL_TO, maxTimeoutSeconds: 60, extra: { feePayer } };
  const taken = [];
  const seller = createServer((req, res) => {
    const v1 = req.url.startsWith("/v1");
    const sent = req.headers[v1 ? "x-payment" : "payment-signature"];
    if (!sent) {
      if (v1) {
        res.writeHead(402, { "content-type": "application/json" });
        return res.end(JSON.stringify({ x402Version: 1, error: "payment required", accepts: [{ ...offer, network: "solana", maxAmountRequired: "10000", resource: `http://x${req.url}`, description: "", mimeType: "application/json" }] }));
      }
      res.writeHead(402, { "PAYMENT-REQUIRED": encodePaymentRequiredHeader({ x402Version: 2, resource: { url: `http://x${req.url}` }, accepts: [{ ...offer, network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", amount: "10000" }] }) });
      return res.end("{}");
    }
    taken.push(JSON.parse(Buffer.from(sent, "base64").toString()));
    res.writeHead(200, { "content-type": "application/json", [v1 ? "X-PAYMENT-RESPONSE" : "PAYMENT-RESPONSE"]: encodePaymentResponseHeader({ success: true, transaction: signature, network: "solana", payer: "practice" }) });
    res.end(JSON.stringify({ data: "paid on Solana in practice" }));
  });
  await new Promise((r) => seller.listen(0, "127.0.0.1", r));
  try {
    const before = spied().length;
    for (const path of ["/v2", "/v1"]) {
      const r = await cli(["pay", `http://127.0.0.1:${seller.address().port}${path}`, "--chain", "solana", "--practice"]);
      assert.equal(r.code, 0, `${path}\n${r.text}`);
      assert.match(r.text, /PRACTICE MODE/);
      assert.match(r.text, /paid on Solana in practice/);
    }
    assert.equal(taken.length, 2);
    assert.ok(taken.every((p) => typeof p.payload.transaction === "string"), "each seller was given a signed transaction");
    const rows = spied().slice(before);
    assert.deepEqual(rows.filter((x) => x.kind === "socket"), []);
    assert.deepEqual(rows.filter((x) => x.kind === "fetch" && x.host !== "127.0.0.1"), [], "no request to another computer");
  } finally {
    seller.close();
  }
});

test("practice keeps the owner's limits and the stop", async () => {
  let r = await cli(["send", "--practice", "--chain", "base", "--to", TO, "--amount", "500"]);
  assert.equal(r.code, 3);
  assert.match(r.text, /max_usd_per_tx/);
  r = await cli(["stop", "--practice"]);
  assert.equal(r.code, 0, r.text);
  r = await cli(["send", "--practice", "--chain", "base", "--to", TO, "--amount", "1"]);
  assert.equal(r.code, 3);
  assert.match(r.text, /kit_stopped/);
});

test("a practice wallet's key is never used outside practice, nor a real wallet's inside it", async () => {
  const practice = join(base, "practice");
  await cli(["practice", "reset"]); // the stop above is over: a fresh practice folder
  // The practice folder copied somewhere and its marker removed: the wallet and the seal still say what it is.
  const stripped = join(scratch, "stripped");
  cpSync(practice, stripped, { recursive: true });
  for (const f of ["practice.json"]) rmSync(join(stripped, f), { force: true });
  let r = await cli(["send", "--chain", "base", "--to", TO, "--amount", "1"], { folder: stripped, env: { SATO_AGENT_RPC_URL: `${origin}/rpc`, SATO_AGENT_BASE_RPC: `${origin}/rpc` } });
  assert.notEqual(r.code, 0, r.text);
  assert.match(r.text, /practice_wallet_mismatch|practice wallet/);
  // Only the wallet file copied, with no seal at all.
  const only = join(scratch, "only");
  mkdirSync(only, { recursive: true, mode: 0o700 });
  cpSync(join(practice, "wallet.json"), join(only, "wallet.json"));
  r = await cli(["backup", "--reveal"], { folder: only });
  assert.notEqual(r.code, 0);
  assert.ok(!/0x[0-9a-f]{64}/i.test(r.text), "no key is printed");

  // A real wallet put into a practice folder.
  const real = join(scratch, "real");
  r = await cli(["init"], { folder: real });
  assert.equal(r.code, 0, r.text);
  const mixed = join(scratch, "mixed");
  mkdirSync(mixed, { recursive: true, mode: 0o700 });
  cpSync(join(real, "wallet.json"), join(mixed, "wallet.json"));
  writeFileSync(join(mixed, "practice.json"), '{"practice":true}\n');
  r = await cli(["send", "--chain", "base", "--to", TO, "--amount", "1"], { folder: mixed });
  assert.notEqual(r.code, 0, r.text);
  assert.ok(!/Sent /.test(r.stdout), r.text);
  // `practice stop` removes a practice folder only.
  r = await cli(["practice", "stop"]);
  assert.equal(r.code, 0, r.text);
  assert.ok(!existsSync(practice));
  r = await cli(["practice", "status"]);
  assert.match(r.stdout, /No practice folder yet/);
});

test("practice reset starts over with a new throwaway wallet", async () => {
  await cli(["practice", "start"]);
  const first = JSON.parse(readFileSync(join(base, "practice", "wallet.json"), "utf8"));
  const r = await cli(["practice", "reset"]);
  assert.equal(r.code, 0, r.text);
  const second = JSON.parse(readFileSync(join(base, "practice", "wallet.json"), "utf8"));
  assert.notDeepEqual(second, first);
  assert.equal(second.practice, true);
});
