// Every action tool of `sato-agent mcp` carried through to the place it submits to, with the submissions counted there: swap and
// bridge at the stand-in Base node (test/outside-world.js), perps at a stand-in Hyperliquid testnet, exchange orders at a stand-in
// exchange, payments at a stand-in seller. Each tool call runs the real command in a child process. Nothing leaves this computer.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync, verify } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { keccak256, parseTransaction } from "viem";
import { freshHome, raisesTakeEffect } from "./helpers.js";
import { DLN, ROUTER, folder, held, seen } from "./outside-world.js";

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const importing = (file) => `--import=${pathToFileURL(fileURLToPath(new URL(file, import.meta.url))).href}`;
const TO = "0x1111111111111111111111111111111111111111";

const clean = { ...process.env };
/** Each test sets the variables its children inherit; they are put back afterwards. */
function environment(t, more) {
  Object.assign(process.env, more);
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!Object.hasOwn(clean, k)) delete process.env[k];
    Object.assign(process.env, clean);
  });
}

function cli(args) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [BIN, ...args], { env: process.env });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.stdin.end();
    p.on("close", (status) => resolve({ status, stdout, stderr, all: stdout + stderr }));
  });
}
/** An owner's command: every approval it asks for is given. */
async function owner(...args) {
  let r = await cli(args);
  for (let i = 0; i < 6 && r.status === 5; i += 1) r = await cli([...args, "--approve", /--approve ([0-9a-f]{8})/.exec(r.all)[1]]);
  assert.equal(r.status, 0, `${args.join(" ")}: ${r.all}`);
  return r;
}

async function connect(t) {
  const { buildServer } = await import("../src/mcp/server.js");
  const built = buildServer();
  const [near, far] = InMemoryTransport.createLinkedPair();
  await built.server.connect(far);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(near);
  t.after(() => client.close());
  return { call: async (name, args = {}) => (await client.callTool({ name, arguments: args })).structuredContent };
}

const shown = (d) => JSON.stringify(d).slice(0, 1500);
const until = async (done, what) => {
  for (let i = 0; i < 300 && !done(); i += 1) await new Promise((r) => setTimeout(r, 100));
  assert.ok(done(), what);
};
const lines = (file) => readFileSync(file, "utf8").split("\n").filter(Boolean);

/** A funded folder whose owner turned the action tools on, with the variables its commands need. */
async function ready(t, { chains = "base", policy = [], more = {} } = {}) {
  const f = await folder({ choose: [], chains, limits: ["--per-tx", "200", "--per-day", "1000"] });
  await f.owner("policy", "set", "--check-gate", "off", "--swap-slippage-bps", "100", ...policy);
  await f.owner("mcp", "actions", "on");
  const env = f.env();
  environment(t, { ...env, NODE_OPTIONS: `${env.NODE_OPTIONS ?? ""} ${importing("./stubs/swap-hub-preload.mjs")}`, ...more });
  raisesTakeEffect();
  return f;
}

/** Dry run, then the same call with its job_id, then the same again. Returns what was executed. */
async function twice(s, name, args, count) {
  const before = count();
  const dry = await s.call(name, args);
  assert.equal(dry.sato_agent.ok, true, `${name} dry run: ${shown(dry)}`);
  assert.equal(count(), before, `${name}: a dry run submits nothing`);
  const go = { ...args, dry_run: false, job_id: dry.mcp.job_id };
  const done = await s.call(name, go);
  assert.equal(done.sato_agent.ok, true, `${name} execute: ${shown(done)}`);
  const after = count();
  const again = await s.call(name, go);
  assert.equal(again.existing, true, `${name} replay: ${shown(again)}`);
  assert.equal(count(), after, `${name}: a replay submits nothing`);
  return { dry, done, job: dry.mcp.job_id, submitted: after - before };
}

const APPROVE = "0x095ea7b3";
const sentTo = (from) => seen.sent.slice(from).map((raw) => parseTransaction(raw));

test("swap over MCP: the dry run sends nothing, the job_id sends one approval and one swap, and a replay is `existing`", async (t) => {
  const f = await ready(t);
  const s = await connect(t);
  const before = seen.sent.length;
  const { job, submitted } = await twice(s, "swap", { chain: "base", from: "USDC", to: "ETH", amount: "100" }, () => seen.sent.length);
  assert.equal(submitted, 2);
  const [approval, swap] = sentTo(before);
  assert.equal(approval.data.slice(0, 10), APPROVE);
  assert.equal(swap.to.toLowerCase(), ROUTER.toLowerCase());
  assert.equal(f.spends().filter((r) => r.kind === "swap" && r.job_id === job).length, 1);
});

test("bridge over MCP: one approval and one order, and a replay is `existing`", async (t) => {
  const f = await ready(t, { chains: "base,arbitrum" });
  process.env.SATO_AGENT_ARBITRUM_RPC = process.env.SATO_AGENT_BASE_RPC;
  const s = await connect(t);
  const before = seen.sent.length;
  const { job, submitted } = await twice(s, "bridge", { from_chain: "base", to_chain: "arbitrum", asset: "USDC", amount: "5", receive: "USDC" }, () => seen.sent.length);
  assert.equal(submitted, 2);
  const [approval, order] = sentTo(before);
  assert.equal(approval.data.slice(0, 10), APPROVE);
  assert.equal(order.to.toLowerCase(), DLN.toLowerCase());
  assert.equal(f.spends().filter((r) => r.kind === "bridge" && r.job_id === job).length, 1);
});

/** A server process over stdio, killed while `waiting` is true of the outside world; returns after it is gone. */
async function killedDuring(t, name, args, waiting) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [BIN, "mcp"], env: { ...process.env } });
  const client = new Client({ name: "test", version: "0" });
  await client.connect(transport);
  const call = client.callTool({ name, arguments: args }).catch((e) => e);
  t.after(() => client.close().catch(() => {}));
  await until(waiting, `${name}: submitted before the server is killed`);
  process.kill(transport.pid, "SIGKILL");
  await call;
}

test("swap: the server is killed while the swap is out; a new server reads the job and a replay sends nothing more", async (t) => {
  const f = await ready(t);
  const before = seen.sent.length;
  let release;
  const hold = new Promise((r) => (release = r));
  held.receipts = (hash) => (sentTo(before).some((tx, i) => tx.to.toLowerCase() === ROUTER.toLowerCase() && keccak256(seen.sent[before + i]) === hash) ? hold : null);
  t.after(() => ((held.receipts = null), release()));
  const go = { chain: "base", from: "USDC", to: "ETH", amount: "100", dry_run: false, job_id: "killed-swap" };
  await killedDuring(t, "swap", go, () => seen.sent.length === before + 2);
  held.receipts = null;
  release();
  const s = await connect(t);
  const job = await s.call("job", { job_id: "killed-swap" });
  assert.equal(job.sato_agent.ok, true, shown(job));
  assert.match(JSON.stringify(job), /killed-swap/);
  const again = await s.call("swap", go);
  assert.equal(again.existing, true, shown(again));
  assert.equal(seen.sent.length, before + 2);
  assert.equal(f.spends().filter((r) => r.job_id === "killed-swap").length, 1);
  // The command of the killed server was not ended with it: it finishes its own record.
  await until(() => f.spends().find((r) => r.job_id === "killed-swap")?.status !== "reserved", "the orphaned command finished");
});

test("pay: the server is killed while the seller holds the paid request; a replay pays nothing more", async (t) => {
  const f = await ready(t);
  const log = join(f.home, "seller.log");
  const hold = join(f.home, "seller.hold");
  writeFileSync(log, "");
  writeFileSync(hold, "");
  Object.assign(process.env, { SATO_TEST_SELLER_LOG: log, SATO_TEST_SELLER_HOLD: hold });
  t.after(() => rmSync(hold, { force: true }));
  const paid = () => lines(log).filter((l) => l.startsWith("paid ")).length;
  const go = { url: "https://x402.test/evm", chain: "base", dry_run: false, job_id: "killed-pay" };
  await killedDuring(t, "pay", go, () => paid() === 1);
  const s = await connect(t);
  const job = await s.call("job", { job_id: "killed-pay" });
  assert.equal(job.sato_agent.ok, true, shown(job));
  const again = await s.call("pay", go);
  assert.equal(again.existing, true, shown(again));
  rmSync(hold, { force: true });
  await until(() => f.spends().find((r) => r.job_id === "killed-pay")?.status !== "reserved", "the orphaned command finished");
  assert.equal((await s.call("pay", go)).existing, true);
  assert.equal(paid(), 1);
  assert.equal(f.spends().filter((r) => r.job_id === "killed-pay").length, 1);
});

test("pay over MCP: a GET preview asks the price once; a POST preview sends nothing; max_price refuses before anything is signed", async (t) => {
  const f = await ready(t);
  const log = join(f.home, "seller.log");
  writeFileSync(log, "");
  process.env.SATO_TEST_SELLER_LOG = log;
  const s = await connect(t);
  const seen_ = () => lines(log);
  const paid = () => seen_().filter((l) => l.startsWith("paid ")).length;
  const url = "https://x402.test/evm"; // asks $0.50

  const get = await s.call("pay", { url, chain: "base" });
  assert.equal(get.sato_agent.ok, true, shown(get));
  assert.deepEqual(seen_(), ["unpaid GET /evm"]);
  const low = await s.call("pay", { url, chain: "base", max_price: "0.1" });
  assert.equal(low.sato_agent.result, "refused", shown(low));
  assert.match(JSON.stringify(low), /price_over_max/);

  writeFileSync(log, "");
  const post = { url, chain: "base", method: "POST", data: '{"order":1}' };
  const dry = await s.call("pay", post);
  assert.equal(dry.sato_agent.ok, true, shown(dry));
  assert.deepEqual([dry.dry_run, dry.request_made, dry.price_usd, dry.mcp.dry_run], [true, false, null, true]);
  assert.deepEqual(seen_(), [], "no request was made for the preview of a POST");
  const go = { ...post, dry_run: false, job_id: dry.mcp.job_id };
  const bare = await s.call("pay", go);
  assert.match(JSON.stringify(bare), /max_price_required/);
  assert.deepEqual(seen_(), []);
  const over = await s.call("pay", { ...go, max_price: "0.1" });
  assert.match(JSON.stringify(over), /price_over_max/, shown(over));
  assert.equal(paid(), 0);
  assert.equal(f.spends().length, 0, "nothing was reserved or signed");
  const done = await s.call("pay", { ...go, max_price: "0.5" });
  assert.equal(done.sato_agent.ok, true, shown(done));
  assert.equal(paid(), 1);
  const again = await s.call("pay", { ...go, max_price: "0.5" });
  assert.equal(again.existing, true, shown(again));
  assert.equal(paid(), 1);
});

test("swap and bridge previews say that a quote request is made and carries the wallet address", async (t) => {
  await ready(t, { chains: "base,arbitrum" });
  process.env.SATO_AGENT_ARBITRUM_RPC = process.env.SATO_AGENT_BASE_RPC;
  const s = await connect(t);
  const before = seen.sent.length;
  for (const [name, args] of [["swap", { chain: "base", from: "USDC", to: "ETH", amount: "100" }], ["bridge", { from_chain: "base", to_chain: "arbitrum", asset: "USDC", amount: "5", receive: "USDC" }]]) {
    const d = await s.call(name, args);
    assert.match(d.mcp.note, /quote request was made to Sato Hub.*wallet's address/, `${name}: ${shown(d)}`);
  }
  assert.equal(seen.sent.length, before);
});

test("perps_open then perps_close over MCP: one order each at the venue, and a replay of either is `existing`", async (t) => {
  const f = await folder({ choose: [], chains: "base", limits: ["--per-tx", "200", "--per-day", "1000"] });
  const venue = join(f.home, "hyperliquid.json");
  const log = join(f.home, "requests.log");
  writeFileSync(venue, JSON.stringify({ fee: 0, agents: [] }));
  writeFileSync(log, "");
  const env = f.env();
  environment(t, { ...env, NODE_OPTIONS: `${env.NODE_OPTIONS ?? ""} ${importing("./stubs/perps-hub-preload.mjs")}`, SATO_AGENT_HL_TESTNET: "1", SATO_TEST_HL_STATE: venue, SATO_TEST_FETCH_LOG: log });
  await owner("policy", "set", "--check-gate", "off", "--swap-slippage-bps", "100", "--perps", "on","--perp-markets", "BTC", "--perp-max-order", "100", "--perp-max-day", "300", "--perp-max-leverage", "3", "--perp-max-orders-per-day", "10");
  await owner("perps", "enable", "--key-days", "30");
  await owner("mcp", "actions", "on");
  raisesTakeEffect();
  const orders = () => lines(log).filter((l) => l.endsWith("/exchange order")).length;
  const s = await connect(t);
  const opened = await twice(s, "perps_open", { market: "BTC", side: "buy", size: "0.001", leverage: 2 }, orders);
  assert.equal(opened.submitted, 1);
  const closed = await twice(s, "perps_close", { market: "BTC" }, orders);
  assert.equal(closed.submitted, 1);
});

// ---------- the exchange ----------

const PORTFOLIO = "11111111-2222-4333-8444-555555555555";
const KEY_NAME = "organizations/12345678-aaaa-4bbb-8ccc-1234567890ab/apiKeys/87654321-aaaa-4bbb-8ccc-ba0987654321";
const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const exchange = { orders: [], asked: [] };
let exchangeServer;

function answer(method, path, body) {
  if (path === "/key_permissions") return { can_view: true, can_trade: true, can_transfer: false, portfolio_uuid: PORTFOLIO, portfolio_type: "DEFAULT" };
  if (path.startsWith("/products/")) {
    const id = path.slice("/products/".length);
    return { product_id: id, price: "100", base_increment: "0.0001", quote_increment: "0.01", price_increment: "0.01", base_min_size: "0.0001", base_max_size: "1000", quote_min_size: "1", quote_max_size: "1000000", product_type: "SPOT", quote_currency_id: id.split("-")[1], base_currency_id: id.split("-")[0], status: "online", is_disabled: false, trading_disabled: false, view_only: false, cancel_only: false, auction_mode: false };
  }
  if (path === "/orders/preview") return { errs: [], commission_total: "0.10", order_total: "10.10", best_bid: "100", best_ask: "100.01" };
  if (path === "/orders" && method === "POST") {
    const o = { order_id: `ord-${exchange.orders.length + 1}`, client_order_id: body.client_order_id, product_id: body.product_id, side: body.side, order_configuration: body.order_configuration, status: "OPEN", filled_size: "0", filled_value: "0", total_fees: "0", average_filled_price: "0", created_time: new Date().toISOString() };
    exchange.orders.push(o);
    return { success: true, success_response: { order_id: o.order_id, product_id: o.product_id, side: o.side, client_order_id: o.client_order_id }, order_configuration: o.order_configuration };
  }
  if (path === "/orders/historical/batch") return { orders: exchange.orders, has_next: false, cursor: "" };
  if (path.startsWith("/orders/historical/")) return { order: exchange.orders.find((o) => o.order_id === path.slice("/orders/historical/".length)) };
  if (path === "/orders/batch_cancel") {
    for (const o of exchange.orders) if (body.order_ids.includes(o.order_id)) o.status = "CANCELLED";
    return { results: body.order_ids.map((id) => ({ success: true, order_id: id })) };
  }
  return { error: "NOT_FOUND" };
}

before(async () => {
  exchangeServer = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const path = new URL(req.url, "http://x").pathname.replace("/api/v3/brokerage", "");
      const [head, claims, signature] = String(req.headers.authorization ?? "").replace(/^Bearer /, "").split(".");
      const signed = signature && verify("sha256", Buffer.from(`${head}.${claims}`), { key: pair.publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"));
      exchange.asked.push(`${req.method} ${path}`);
      res.writeHead(signed ? 200 : 401, { "content-type": "application/json" });
      res.end(JSON.stringify(signed ? answer(req.method, path, raw ? JSON.parse(raw) : null) : { message: "bad token" }));
    });
  });
  await new Promise((r) => exchangeServer.listen(0, "127.0.0.1", r));
});
after(() => exchangeServer.close());

test("exchange_order then exchange_cancel over MCP: one order posted, one cancel sent, and a replay posts nothing", async (t) => {
  const home = freshHome();
  environment(t, {
    NODE_OPTIONS: `${clean.NODE_OPTIONS ?? ""} ${importing("./exchange-preload.js")}`,
    CB_FAKE_URL: `http://127.0.0.1:${exchangeServer.address().port}`,
    SATO_AGENT_CB_KEY_NAME: KEY_NAME,
    SATO_AGENT_CB_PRIVATE_KEY: pair.privateKey.export({ type: "sec1", format: "pem" }),
    SATO_AGENT_CB_PORTFOLIO: PORTFOLIO,
  });
  await owner("init");
  await owner("policy", "set", "--chains", "base", "--per-tx", "70", "--per-day", "100", "--approval", "auto", "--check-gate", "off");
  await owner("mcp", "actions", "on");
  raisesTakeEffect();
  // The exchange limits in force, as they are a day after the owner approved them.
  process.env.SATO_AGENT_HOME = home;
  const { appendExchange } = await import("../src/exchange/ledger.js");
  appendExchange({ kind: "lower", limits: { per_order_usd: "50", per_day_usd: "100", products: ["BTC-USD"], portfolio: PORTFOLIO } });
  const s = await connect(t);
  const posted = () => exchange.asked.filter((a) => a === "POST /orders").length;
  const cancels = () => exchange.asked.filter((a) => a === "POST /orders/batch_cancel").length;
  const { job, submitted } = await twice(s, "exchange_order", { product: "BTC-USD", side: "buy", limit: "100", size: "0.1" }, posted);
  assert.equal(submitted, 1);
  const cancelled = await s.call("exchange_cancel", { order: job });
  assert.equal(cancelled.sato_agent.ok, true, shown(cancelled));
  assert.equal(cancels(), 1);
  assert.equal(exchange.orders[0].status, "CANCELLED");
  assert.equal(posted(), 1);
});

// ---------- practice ----------

test("`mcp --practice`: the banner is on stderr only, every result says practice, what practice supports is carried out, and nothing leaves", async (t) => {
  const home = freshHome();
  const spy = join(dirname(home), "spy.log");
  const sockets = join(dirname(home), "guard.log");
  writeFileSync(sockets, "");
  writeFileSync(spy, "");
  let paid = 0;
  const seller = createServer((req, res) => {
    const origin = `http://127.0.0.1:${seller.address().port}`;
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
  await new Promise((r) => seller.listen(0, "127.0.0.1", r));
  t.after(() => seller.close());
  // test/stubs/practice-spy.mjs under the kit's own practice guard: whatever it logs is what would have left the process.
  environment(t, { NODE_OPTIONS: `${clean.NODE_OPTIONS ?? ""} ${importing("./stubs/practice-spy.mjs")}`, PRACTICE_SPY_LOG: spy, SATO_TEST_GUARD_LOG: sockets, SATO_AGENT_KEYSTORE: "file", SATO_AGENT_BASE_RPC: "https://mainnet.base.org", SATO_AGENT_MCP_URL: "https://satohub.ai/api/mcp" });
  await owner("practice", "start");
  await owner("mcp", "actions", "on", "--practice");
  process.env.SATO_AGENT_HOME = join(home, "practice");
  raisesTakeEffect();
  process.env.SATO_AGENT_HOME = home;

  const transport = new StdioClientTransport({ command: process.execPath, args: [BIN, "mcp", "--practice"], env: { ...process.env }, stderr: "pipe" });
  let stderr = "";
  transport.stderr.on("data", (d) => (stderr += d));
  const client = new Client({ name: "test", version: "0" });
  await client.connect(transport);
  t.after(() => client.close().catch(() => {}));
  // A line of the banner on standard output would break the protocol: the client's parser reports that here.
  const broken = [];
  client.onerror = (e) => broken.push(e.message);
  const s = { call: async (name, args = {}) => (await client.callTool({ name, arguments: args })).structuredContent };
  const inPractice = (d, what) => assert.equal(d.practice, true, `${what}: ${shown(d)}`);

  for (const name of ["kit_status", "mcp_status", "overview"]) {
    const d = await s.call(name);
    assert.equal(d.sato_agent.ok, true, `${name}: ${shown(d)}`);
    inPractice(d, name);
  }
  const ledger = join(home, "practice", "ledger.jsonl");
  // One id per spend, however many lines its record takes.
  const spent = () => new Set((existsSync(ledger) ? lines(ledger).map(JSON.parse) : []).filter((r) => r.id && ["send", "swap", "x402"].includes(r.kind)).map((r) => r.id)).size;
  const url = `http://127.0.0.1:${seller.address().port}/paid`;
  for (const [name, args] of [
    ["send", { chain: "base", to: TO, amount: "5" }],
    ["swap", { chain: "base", from: "USDC", to: "ETH", amount: "20" }],
    ["pay", { url, chain: "base" }],
  ]) {
    const before = spent();
    const dry = await s.call(name, args);
    assert.equal(dry.sato_agent.ok, true, `${name} dry run: ${shown(dry)}`);
    inPractice(dry, `${name} dry run`);
    assert.equal(spent(), before, `${name}: a dry run reserves nothing`);
    const go = { ...args, dry_run: false, job_id: dry.mcp.job_id };
    const done = await s.call(name, go);
    assert.equal(done.sato_agent.ok, true, `${name}: ${shown(done)}`);
    inPractice(done, name);
    const again = await s.call(name, go);
    assert.equal(again.existing, true, `${name} replay: ${shown(again)}`);
    inPractice(again, `${name} replay`);
    assert.equal(spent(), before + 1, name);
  }
  assert.equal(paid, 1, "the seller on this computer was paid once, with a practice signature");

  // What practice does not carry out is refused, and says it is practice; so is what this server itself refuses.
  for (const [name, args] of [["bridge", { from_chain: "base", to_chain: "arbitrum", asset: "USDC", amount: "5" }], ["perps_close", { market: "BTC" }]]) {
    const d = await s.call(name, args);
    assert.equal(d.sato_agent.ok, false, `${name}: ${shown(d)}`);
    assert.match(JSON.stringify(d), /practice_not_available/, name);
    inPractice(d, name);
  }
  inPractice(await s.call("send", { chain: "base" }), "a wrong input");
  inPractice(await s.call("no_such_tool"), "an unknown tool");

  assert.match(stderr, /PRACTICE MODE/);
  assert.deepEqual(broken, []);
  const left = lines(spy).map(JSON.parse).filter((r) => !["127.0.0.1", "localhost", "::1", "[::1]"].includes(r.host));
  assert.deepEqual(left, [], "nothing was asked of another computer");
  assert.equal(lines(sockets).length, 0, "no connection to another computer was opened");
});
