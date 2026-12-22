// The address of an owner's own RPC (SATO_AGENT_<CHAIN>_RPC, SATO_AGENT_SOLANA_RPC, SATO_AGENT_RECEIPTS_RPC) often holds an access key,
// in its path, its query or its user name and password. Error texts of viem, of @solana/kit, of Node and of the RPC itself repeat it.
// Here: the real CLI is run against RPCs that fail in different ways, and nothing it prints, saves or sends may hold the key. The key
// is a made-up word, every server is on this computer, and every spawned CLI runs with test/stubs/only-local.mjs, so nothing else can
// be reached. The wallet is made in the test's own temporary folder.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync,readFileSync, readdirSync, statSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { raisesTakeEffect } from "./helpers.js";

const dir = mkdtempSync(join(tmpdir(), "sato-agent-rpc-address-"));
const TEMPLATE = join(dir, "template");
process.env.SATO_AGENT_HOME = TEMPLATE;
await import("./stubs/only-local.mjs"); // this process too
const { initWallet } = await import("../src/wallet.js");
const { setPolicy } = await import("../src/policy.js");
const { record } = await import("../src/ledger.js");
const { hideRpc, hideRpcInRow } = await import("../src/rpc-redact.js");
const { isRetryable } = await import("../src/rpc.js");

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const STUB = new URL("./stubs/only-local.mjs", import.meta.url).href;
const KEY = "FAKEPATHKEY0123456789abcdef0123456789";
const LEAK = /FAKEPA/i; // the first letters are enough: a text can be cut in the middle of the key
const TO = "0x1111111111111111111111111111111111111111";
const SOL_TO = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const TX = `0x${"ab".repeat(32)}`;

const servers = [];
async function serve(handler) {
  const s = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => handler(req, res, raw));
  });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  servers.push(s);
  return `127.0.0.1:${s.address().port}`;
}
const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

const word = (n) => `0x${BigInt(n).toString(16).padStart(64, "0")}`;
/** What a working Base node answers to the reads a small send makes. */
const READS = {
  eth_chainId: () => "0x2105",
  eth_call: ([{ data }]) => {
    const now = Math.floor(Date.now() / 1000);
    if (data.startsWith("0xfeaf968c")) return `0x${[1, 3000e8, now - 60, now - 60, 1].map((n) => word(n).slice(2)).join("")}`; // latestRoundData
    if (data.startsWith("0x313ce567")) return word(8); // decimals
    return word(data.startsWith("0x70a08231") ? 5_000_000 : 1); // balanceOf; anything else answers "true"
  },
  eth_getCode: () => "0x",
  eth_getBalance: () => "0x16345785d8a0000",
  eth_blockNumber: () => "0x64",
  eth_getTransactionCount: () => "0x0",
  eth_estimateGas: () => "0xfde8",
  eth_maxPriorityFeePerGas: () => "0x1",
  eth_getBlockByNumber: () => ({ number: "0x64", hash: word(1), baseFeePerGas: "0x1", timestamp: "0x1", transactions: [] }),
  // The same for Solana.
  getAccountInfo: () => ({ context: { slot: 100 }, value: null }),
  getBalance: () => ({ context: { slot: 100 }, value: 1_000_000_000 }),
  getTokenAccountsByOwner: () => ({ context: { slot: 100 }, value: [] }),
  getMinimumBalanceForRentExemption: () => 890_880,
  getLatestBlockhash: () => ({ context: { slot: 100 }, value: { blockhash: SOL_TO, lastValidBlockHeight: 250 } }),
  simulateTransaction: () => ({ context: { slot: 100 }, value: { err: null, logs: [], accounts: null, unitsConsumed: 1000, returnData: null } }),
};
/** A node that answers the reads and fails what `fails` picks, with an error that repeats the address it was called at. */
const nodeCalls = []; // the methods such a node was asked for
const node = (fails, why) => (req, res, raw) => {
  const j = JSON.parse(raw || "{}");
  nodeCalls.push(j.method);
  const answer = fails(j) ? undefined : READS[j.method]?.(j.params);
  if (answer !== undefined) return json(res, 200, { jsonrpc: "2.0", id: j.id, result: answer });
  return json(res, 200, { jsonrpc: "2.0", id: j.id, error: { code: j.method?.startsWith("eth_") ? -32000 : -32603, message: `${why}: ${echo(req)}` } });
};
// What proxies and gateways do: repeat the address they were called at, in a few spellings.
const echo = (req) => {
  const url = `http://${req.headers.host}${req.url}`;
  return `no access for ${url} (${encodeURIComponent(url)}): Cannot POST ${req.url}`;
};

const sent = []; // everything that reached the stand-in for Sato Hub
const hosts = {};
before(async () => {
  hosts.forbids = await serve((req, res) => {
    res.writeHead(403, { "content-type": "text/plain" });
    res.end("Forbidden");
  });
  hosts.repeats = await serve((req, res, raw) => json(res, 403, { jsonrpc: "2.0", id: JSON.parse(raw || "{}").id ?? 1, error: { code: -32000, message: echo(req) } }));
  hosts.limits = await serve((req, res) => {
    res.writeHead(429, { "content-type": "text/plain" });
    res.end(echo(req));
  });
  hosts.wrong = await serve((req, res, raw) => json(res, 200, { jsonrpc: "2.0", id: JSON.parse(raw || "{}").id ?? 1, result: "0x7b" }));
  // Answers every read, then refuses the transaction itself.
  hosts.half = await serve(node(() => false, "transaction rejected"));
  // Answers the other reads and fails the simulation: what was reserved is given back in the ledger, with the reason.
  hosts.sim = await serve(node((j) => j.method === "simulateTransaction" || (j.method === "eth_call" && j.params[0].data.startsWith("0xa9059cbb")), "simulation failed"));
  const closed = http.createServer();
  await new Promise((r) => closed.listen(0, "127.0.0.1", r));
  hosts.closed = `127.0.0.1:${closed.address().port}`;
  await new Promise((r) => closed.close(r));
  hosts.hub = await serve((req, res, raw) => {
    sent.push(`${req.method} ${req.url} ${JSON.stringify(req.headers)} ${raw}`);
    json(res, 200, { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "Preflight: go (mock)" }], structuredContent: { verdict: "go", rule: "A1", target: { kind: "address" }, checked_at: "2026-12-22T00:00:00Z" } } });
  });
  // A shop that asks for 0.01 USDC on Solana: the wallet reads the chain to build that payment.
  hosts.shop = await serve((req, res) =>
    json(res, 402, {
      x402Version: 1,
      error: "payment required",
      accepts: [{ scheme: "exact", network: "solana", maxAmountRequired: "10000", asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", payTo: SOL_TO, resource: `http://${req.headers.host}${req.url}`, description: "x", mimeType: "application/json", maxTimeoutSeconds: 60, extra: { feePayer: BONK } }],
    }),
  );
  initWallet();
  setPolicy({ chains: "base,solana,polygon", perTx: "10", perDay: "50", approval: "auto", swaps: "on", bridges: "on", purchases: "auto" });
  raisesTakeEffect();
  // Two payments that were signed and never confirmed, for `reconcile`.
  const open = (id, chain, to, signed) => {
    record({ id, kind: "send", status: "submitted", chain, asset: "USDC", usd: 1, to });
    record({ id, status: "signed", ...signed });
  };
  open("1b671a64-40d5-491e-99b0-da01ff1f3341", "base", TO, { tx: TX, tx_nonce: 0 });
  open("2b671a64-40d5-491e-99b0-da01ff1f3342", "solana", SOL_TO, { tx: "5".repeat(88), expires_by_height: 100 });
});
after(() => {
  for (const s of servers) {
    s.closeAllConnections?.();
    s.close();
  }
});

/** The address the owner set, by what is wrong with it or with the RPC behind it. */
const ADDRESSES = {
  "key in the path, HTTP 403": () => `http://${hosts.forbids}/v2/${KEY}`,
  "the same with a trailing slash": () => `http://${hosts.forbids}/v2/${KEY}/`,
  "key in the query, HTTP 403": () => `http://${hosts.forbids}/rpc?apikey=${KEY}&x=1`,
  "the RPC repeats the address": () => `http://${hosts.repeats}/v2/${KEY}`,
  "the RPC repeats the query": () => `http://${hosts.repeats}/?apikey=${KEY}`,
  "HTTP 429 that repeats the address": () => `http://${hosts.limits}/v2/${KEY}`,
  "connection refused": () => `http://${hosts.closed}/v2/${KEY}`,
  "password in the address": () => `http://owner:${KEY}@${hosts.forbids}/`,
  "another chain": () => `http://${hosts.wrong}/v2/${KEY}`,
  "not an address": () => `http//${hosts.forbids}/v2/${KEY}`,
  "not an address, then one that answers 403": () => `htp:/ /${KEY}, http://${hosts.forbids}/v2/${KEY}`,
  "refuses the transaction": () => `http://${hosts.half}/v2/${KEY}`,
  "fails the simulation": () => `http://${hosts.sim}/v2/${KEY}`,
};

const COMMANDS = {
  balance: () => ["balance"],
  "send, Base": () => ["send", "--chain", "base", "--to", TO, "--amount", "1", "--skip-check"],
  "send --dry-run, Base": () => ["send", "--chain", "base", "--to", TO, "--amount", "1", "--dry-run", "--skip-check"],
  "send, Polygon": () => ["send", "--chain", "polygon", "--to", TO, "--amount", "1", "--skip-check"],
  "send --asset, Base": () => ["send", "--chain", "base", "--to", TO, "--amount", "0.001", "--asset", "ETH", "--skip-check"],
  "send, Solana": () => ["send", "--chain", "solana", "--to", SOL_TO, "--amount", "1", "--skip-check"],
  "send --dry-run, Solana": () => ["send", "--chain", "solana", "--to", SOL_TO, "--amount", "1", "--dry-run", "--skip-check"],
  "send --asset, Solana": () => ["send", "--chain", "solana", "--to", SOL_TO, "--amount", "1", "--asset", BONK, "--skip-check"],
  "swap all, Base": () => ["swap", "--chain", "base", "--from", "0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22", "--to", "ETH", "--amount", "all"],
  "swap all, Solana": () => ["swap", "--chain", "solana", "--from", BONK, "--to", "SOL", "--amount", "all"],
  price: () => ["price", "--from", "ETH", "--to", "USDC", "--amount", "0.01"],
  "swap, Solana": () => ["swap", "--chain", "solana", "--from", "SOL", "--to", BONK, "--amount", "0.01"],
  "bridge all": () => ["bridge", "--chain", "base", "--to-chain", "solana", "--asset", "USDC", "--amount", "all"],
  "token, Base": () => ["token", "0x4200000000000000000000000000000000000006", "--chain", "base"],
  "token, Solana": () => ["token", BONK, "--chain", "solana"],
  "buy, Solana Pay": () => ["buy", `solana:${SOL_TO}?amount=1&spl-token=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`],
  "buy, Ethereum link": () => ["buy", `ethereum:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913@8453/transfer?address=${TO}&uint256=1000000`],
  "pay, x402 on Solana": () => ["pay", `http://${hosts.shop}/premium`, "--chain", "solana", "--skip-check"],
  register: () => ["register", "--chain", "base", "--name", "x", "--description", "y"],
  "passport set-wallet --dry-run": () => ["passport", "set-wallet", "--agent-id", "1", "--chain", "base", "--dry-run"],
  "check (build receipts)": () => ["check", "npm install @solana/kit@8.4.0"],
  reconcile: () => ["reconcile"],
  "bridge status": () => ["bridge", "status"],
  history: () => ["history"],
  proof: () => ["proof"],
  status: () => ["status"],
  doctor: () => ["doctor"],
};

let runs = 0;
/** One run of the CLI in a copy of the prepared folder; `address` is set as each of `variables`, by default every RPC variable the kit reads. */
async function run(args, address, variables = ["BASE", "BNB", "ARBITRUM", "POLYGON", "SOLANA", "RECEIPTS"], more = {}) {
  const home = join(dir, `home-${++runs}`);
  cpSync(TEMPLATE, home, { recursive: true });
  const env = { ...process.env, HOME: dir, SATO_AGENT_HOME: home, SATO_AGENT_MCP_URL: `http://${hosts.hub}/api/mcp`, SATO_AGENT_HL_TESTNET: "1", ...more };
  for (const v of variables) env[`SATO_AGENT_${v}_RPC`] = address;
  return await new Promise((resolve) => {
    const p = spawn(process.execPath, ["--import", STUB, BIN, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (status) => resolve({ status, stdout, stderr, home }));
  });
}

/** Where a run left the key: an output, or a file of its folder. */
function leaks({ stdout, stderr, home }) {
  const files = readdirSync(home, { recursive: true }).filter((f) => statSync(join(home, f)).isFile());
  return [...(LEAK.test(stdout) ? ["stdout"] : []), ...(LEAK.test(stderr) ? ["stderr"] : []), ...files.filter((f) => LEAK.test(readFileSync(join(home, f), "utf8")))];
}

async function inParallel(jobs, width = 8) {
  const out = [];
  const next = jobs.entries();
  await Promise.all(Array.from({ length: width }, async () => { for (const [i, job] of next) out[i] = await job(); }));
  return out;
}

test("no command prints, saves or sends the key in an RPC address, in text or in JSON, however the RPC fails", async () => {
  const jobs = Object.entries(COMMANDS).flatMap(([command, args]) =>
    Object.entries(ADDRESSES).flatMap(([wrong, address]) =>
      [[], ["--json"]].map((mode) => async () => {
        const r = await run([...args(), ...mode], address());
        if (mode.length) assert.doesNotThrow(() => JSON.parse(r.stdout), `${command}, ${wrong}: one document, got ${r.stdout.replace(LEAK, "[key]")}`);
        return leaks(r).map((where) => `${command}${mode.length ? " --json" : ""} | ${where} | ${wrong}`);
      }),
    ),
  );
  assert.deepEqual((await inParallel(jobs)).flat(), []);
  assert.deepEqual(sent.filter((s) => LEAK.test(s)), [], "nothing that reached Sato Hub");
});

test("the error still says which host failed and why, and which variable holds a value that is no address", async () => {
  const forbidden = await run(["balance"], ADDRESSES["key in the path, HTTP 403"]());
  assert.match(forbidden.stdout, /HTTP request failed/);
  assert.match(forbidden.stdout, /Status: 403/);
  assert.ok(forbidden.stdout.includes(`URL: ${hosts.forbids}`), forbidden.stdout.replace(LEAK, "[key]"));

  const malformed = await run(["send", "--chain", "solana", "--to", SOL_TO, "--amount", "1", "--skip-check"], ADDRESSES["not an address"](), ["SOLANA"]);
  assert.equal(malformed.status, 1);
  assert.match(malformed.stderr, /Failed to parse URL from SATO_AGENT_SOLANA_RPC \(not a valid http or https address\)/);
});

test("a ledger row keeps the RPC's own words and its host, without the address", async () => {
  const last = (r) => JSON.parse(readFileSync(join(r.home, "ledger.jsonl"), "utf8").trim().split("\n").at(-1));
  const send = ["send", "--chain", "solana", "--to", SOL_TO, "--amount", "1", "--skip-check"];
  const released = last(await run(send, ADDRESSES["fails the simulation"]()));
  assert.equal(released.status, "failed");
  assert.match(released.error, /simulation failed: no access for 127\.0\.0\.1/);
  assert.ok(released.error.includes(hosts.sim));

  // Signed and refused: unknown (exit 4), sent once, and the signature in the row is whole.
  const before = nodeCalls.length;
  const refused = await run(send, ADDRESSES["refuses the transaction"]());
  assert.equal(refused.status, 4);
  assert.equal(nodeCalls.slice(before).filter((m) => m === "sendTransaction").length, 1);
  const signed = readFileSync(join(refused.home, "ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).findLast((r) => r.status === "signed");
  assert.match(signed.tx, /^[1-9A-HJ-NP-Za-km-z]{86,88}$/);
  assert.ok(refused.stderr.includes(signed.tx));
});

test("research: an answer that repeats the RPC address is printed without the key, in text and in JSON", async () => {
  // `research` repeats Sato Hub's own error words. Here the address asked is one that answers with the owner's RPC address in its error.
  const address = ADDRESSES["fails the simulation"]();
  for (const mode of [[], ["--json"]]) {
    const r = await run(["research", "economy", ...mode], address, ["BASE"], { SATO_AGENT_MCP_URL: address });
    assert.equal(r.status, 1);
    const said = mode.length ? JSON.stringify(JSON.parse(r.stdout)) : r.stderr;
    assert.ok(said.includes(`simulation failed: no access for ${hosts.sim}`), said.replace(LEAK, "[key]"));
    assert.deepEqual(leaks(r), []);
  }
});

test("whether a call may be made again is decided on the original error, which stays as it is", async () => {
  const address = ADDRESSES["the RPC repeats the address"]();
  process.env.SATO_AGENT_BASE_RPC = address;
  try {
    for (const [name, code, method, again] of [
      ["RpcRequestError", -32000, "eth_sendRawTransaction", false],
      ["RpcRequestError", -32005, "eth_sendRawTransaction", true],
      ["TimeoutError", undefined, "eth_sendRawTransaction", false],
      ["TimeoutError", undefined, "eth_call", true],
    ]) {
      const words = `rejected by ${address}`;
      const err = Object.assign(new Error(words), { name, code, details: words });
      const row = { id: "x", error: err.message };
      const saved = hideRpcInRow(row);
      assert.doesNotMatch(hideRpc(err.message), LEAK);
      assert.doesNotMatch(saved.error, LEAK);
      assert.deepEqual([err.message, err.details, row.error], [words, words, words]);
      assert.equal(isRetryable(err, method), again, `${name} ${code} ${method}`);
    }
  } finally {
    delete process.env.SATO_AGENT_BASE_RPC;
  }
  // The files that read an error's words to decide do not import the helper: it runs only where text is printed or saved.
  for (const f of ["rpc.js", "base.js", "solana.js", "errors.js", "swap/evm.js", "bridge/run.js"]) {
    assert.doesNotMatch(readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8"), /rpc-redact/, f);
  }
});

test("hideRpc: every spelling of an address becomes its host", () => {
  const H = "rpc.example";
  const url = `https://${H}/v2/${KEY}`;
  const enc = encodeURIComponent;
  const cases = [
    // [the variable, the text, what is left]
    [url, `failed: ${url}`, `failed: ${H}`],
    [url, `failed: ${url}/`, `failed: ${H}`],
    [`${url}/`, `failed: ${url}`, `failed: ${H}`],
    [url, `(${url}).`, `(${H}).`],
    [url, `"${url}", again`, `"${H}", again`],
    [url, `to=${enc(url)}`, `to=${H}`],
    [url, `to=${enc(enc(url))}`, `to=${H}`],
    [url, JSON.stringify({ at: url }).replaceAll("/", "\\/"), `{"at":"${H}"}`],
    [url, `HTTPS://RPC.EXAMPLE/v2/${KEY}`, H],
    [`HTTPS://RPC.Example:443/v2/${KEY}`, `at ${url}`, `at ${H}`],
    [url, `at https://${H}:443/v2/${KEY}`, `at ${H}`],
    [url, `at ${url}?x=1#y`, `at ${H}`],
    [url, `Cannot POST /v2/${KEY}`, "Cannot POST [hidden]"],
    [url, `key ${KEY} is not known`, "key [hidden] is not known"],
    [url, `key ${KEY.toLowerCase()} is not known`, "key [hidden] is not known"],
    [url, `at ${url.slice(0, 32)}…`, `at ${H}…`],
    [url, `key ${KEY.slice(0, 12)}…`, "key [hidden]…"],
    [`https://${H}/?apikey=${KEY}&x=1`, `at https://${H}/?apikey=${KEY}&x=1 and https://${H}?x=1&apikey=${KEY}`, `at ${H} and ${H}`],
    [`https://${H}/?key=a ${KEY}`, `at https://${H}/?key=a%20${KEY}`, `at ${H}`],
    [`https://owner:${KEY}@${H}/`, `includes credentials: https://owner:${KEY}@${H}/`, `includes credentials: ${H}`],
    [`https://owner:${KEY}@${H}/`, `cut: https://owner:${KEY.slice(0, 9)}`, `cut: ${H}`],
    [`https://owner:${KEY}@${H}/`, `authorization: Basic ${Buffer.from(`owner:${KEY}`).toString("base64")}`, "authorization: Basic [hidden]"],
    [`https://${H}:8545/${KEY}`, `at https://${H}:8545/${KEY}`, `at ${H}:8545`],
    [`https://other.example/${KEY}b, ${url}`, `https://other.example/${KEY}b then ${url}`, `other.example then ${H}`],
    [`https://${H}/v2/fakelowerkey`, `at https://${H}/v2/fakelowerkey`, `at ${H}`], // no key by its looks, and still part of the address
    [`htps:/${KEY}`,`Failed to parse URL from htps:/${KEY}`, "Failed to parse URL from SATO_AGENT_BASE_RPC (not a valid http or https address)"],
    [`wss://${H}/${KEY}`, `at wss://${H}/${KEY}`, "at SATO_AGENT_BASE_RPC (not a valid http or https address)"],
    [KEY, `Invalid URL: ${KEY}`, "Invalid URL: SATO_AGENT_BASE_RPC (not a valid http or https address)"],
  ];
  for (const [set, text, left] of cases) {
    const env = { SATO_AGENT_BASE_RPC: set };
    assert.equal(hideRpc(text, env), left, text);
    assert.equal(hideRpc(left, env), left, `twice: ${text}`);
  }
  for (const name of ["BASE", "BNB", "ARBITRUM", "POLYGON", "SOLANA", "RECEIPTS"]) assert.equal(hideRpc(url, { [`SATO_AGENT_${name}_RPC`]: url }), H, name);
  assert.equal(hideRpc("from nonsense://x", { SATO_AGENT_BASE_RPC: "nonsense://x", SATO_AGENT_SOLANA_RPC: "nonsense://x" }), "from SATO_AGENT_BASE_RPC and SATO_AGENT_SOLANA_RPC (not a valid http or https address)");
});

test("hideRpc: another URL on the RPC's own host stays whole, unless it holds a login or a key part of the owner's address", () => {
  const H = "rpc.example";
  const enc = encodeURIComponent;
  const shop = `https://${H}/x402/premium?day=2026-12-22`;
  const addresses = [`https://${H}/v2/${KEY}`, `https://${H}/?apikey=${KEY}`, `https://${H}/v2/fakelowerkey`, `https://owner:${KEY}@${H}/`, `https://${H}/?api-key=demo`, `https://${H}/?network=mainnet`, `https://${H}/x402`, `https://${H}/x402/`, `https://${H}/v2/shkey7`];
  for (const address of addresses) {
    const env = { SATO_AGENT_BASE_RPC: address };
    for (const t of [`Pay 0.01 USDC for ${shop}?`, `(${shop}).`, `to=${enc(shop)}`, JSON.stringify({ url: shop }).replaceAll("/", "\\/"), `https://${H}:443/x402/report`, `https://${H}/v2/pools`, `https://${H}/`]) assert.equal(hideRpc(t, env), t, `${address}: ${t}`);
    // The address itself, however it is written.
    for (const t of [address, address.toUpperCase(), enc(address), enc(enc(address)), address.replaceAll("/", "\\/")]) assert.equal(hideRpc(`at ${t}`, env), `at ${H}`, `${address}: ${t}`);
    assert.equal(hideRpc(`at https://someone:x@${H}/x402`, env), `at ${H}`, "a login is never shown");
  }
  const holds = [
    [`https://${H}/v2/${KEY}`, [`https://${H}/x402/${KEY}`, `https://${H}/x402?from=${enc(`/v2/${KEY}`)}`, `https://${H}/v2/${KEY}/premium`, `https://${H}/x402/${KEY.toLowerCase()}`, `https://${H}/x402/${KEY.slice(0, 8)}`, `https://${H}/v2/${KEY.slice(0, 3)}`, `https%3A%2F%2F${H}%2Fv2%2F${KEY.slice(0, 7)}%`, `https%253A%252F%252F${H}%252Fv2%252F${KEY.slice(0, 7)}%25`]],
    [`https://${H}/?apikey=${KEY}`, [`https://${H}/x402?apikey=${KEY}`, `https://${H}/x402/${KEY}`, `https://${H}?apikey=${KEY.slice(0, 2)}`]],
    [`https://${H}/v2/fakelowerkey`, [`https://${H}/v2/fakelowerkey/premium`, `https://${H}/x402?k=fakelowerkey`, `https://${H}/v2/fakelo`]],
    [`https://${H}/?api-key=demo`, [`https://${H}/x402?api-key=demo`, `https://${H}/x402?${enc("api-key=demo")}`]],
    [`https://${H}/v2/shkey7`, [`https://${H}/v3/shkey7/x`]],
    // "premium" can be the key of this one, so a page that repeats it is not shown.
    [`https://${H}/x402/premium`, [`https://${H}/x402/premium?day=2026-12-22`, `https://${H}/premium`]],
  ];
  for (const [address, all] of holds) for (const t of all) assert.equal(hideRpc(`at ${t}…`, { SATO_AGENT_BASE_RPC: address }), `at ${H}…`, `${address}: ${t}`);
});

test("pay: the owner who approves a paid URL on the RPC's own host sees all of it, and never the key", async () => {
  const shop = hosts.shop;
  const page = `http://${shop}/x402/premium?day=2026-12-22`;
  const { home } = await run(["policy", "set", "--approval", "ask"], "", []);
  for (const address of [`http://${shop}/v2/${KEY}`, `http://${shop}/x402`]) {
    for (const mode of [[], ["--json"]]) {
      const r = await run(["pay", page, "--chain", "solana", "--skip-check", ...mode], address, undefined, { SATO_AGENT_HOME: home });
      const shown = mode.length ? r.stdout : r.stderr;
      assert.equal(r.status, 5, `asks for the owner's approval: ${r.stdout}${r.stderr}`);
      assert.ok(shown.includes(page), `${address}: ${shown}`);
      assert.deepEqual(leaks({ ...r, home }), []);
    }
  }
});

test("hideRpc leaves everything else as it is: other addresses, hashes, amounts, and an RPC address that holds only a host", () => {
  const set = { SATO_AGENT_BASE_RPC: `https://base-mainnet.rpc.example/v2/${KEY}`, SATO_AGENT_SOLANA_RPC: "https://solana.example" };
  const texts = [
    `Sent 1 USDC on base to ${TO}\n  https://basescan.org/tx/${TX}`,
    "execution reverted: v2 pool on base-mainnet has no liquidity",
    "https://base-mainnet.rpc.example.org/v2/x and https://my-base-mainnet.rpc.example/v2/x",
    "https://base-mainnet.rpc.example:8545/x",
    "https://solana.example/ answered 403",
    "https://mainnet.base.org: HTTP 429",
    `prefix${KEY.slice(0, 10)}word`,
    "",
  ];
  for (const t of texts) assert.equal(hideRpc(t, set), t);
  for (const t of texts) assert.equal(hideRpc(t, {}), t);

  // The name of a query parameter is no key, and neither is a plain word as its value.
  const queries = [
    ["https://rpc.example/?network=mainnet", ["The network fee is paid in ETH.", "network=testnet is not served here", "Solana mainnet"]],
    [`https://rpc.example/?api-key=${KEY}`, ["set an api-key first", "api-key=other", "the API-KEY header"]],
    [`https://rpc.example/v2?network=mainnet&api-key=${KEY}`, ["The network fee is paid in ETH.", "an api-key for v2 on mainnet"]],
    ["https://rpc.example/?api-key=demo", ["set an api-key first", "a demo of api-key=other"]],
  ];
  for (const [address, all] of queries) for (const t of all) assert.equal(hideRpc(t, { SATO_AGENT_BASE_RPC: address }), t, `${address}: ${t}`);
  // The value is hidden where it can be a key.
  assert.equal(hideRpc(`bad api-key=${KEY} (${KEY.slice(0, 9)}…)`, { SATO_AGENT_BASE_RPC: queries[1][0] }), "bad api-key=[hidden] ([hidden]…)");
  assert.equal(hideRpc("bad api-key=demo", { SATO_AGENT_BASE_RPC: queries[3][0] }), "bad api-key=[hidden]");
  assert.equal(hideRpc("bad id=ab12cd7", { SATO_AGENT_BASE_RPC: "https://rpc.example/?id=ab12cd7" }), "bad id=[hidden]");

  assert.equal(hideRpc(`at https://rpc.example/${KEY}`, {}), `at https://rpc.example/${KEY}`, "nothing is set, so nothing is known");

  // A row's ids, hashes and amounts are saved exactly; only sentences and addresses are read.
  const row = { id: KEY, tx: TX, usd: 1.5, n: null, ok: true, more: { list: [KEY, `at https://base-mainnet.rpc.example/v2/${KEY}`] } };
  assert.deepEqual(hideRpcInRow(row, set), { ...row, more: { list: [KEY, "at base-mainnet.rpc.example"] } });
});
