// `sell`: the seller side of x402, offline. The buyer is the kit's own `pay` (src/x402.js) with throwaway keys; the facilitator
// and, for Solana, the node are local stand-ins. Nothing is settled or broadcast.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before, beforeEach } from "node:test";
import { fileURLToPath } from "node:url";
import { generateKeyPairSigner, getBase58Decoder, getBase64Decoder, getBase64Encoder, getTransactionDecoder, getTransactionEncoder } from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { encodeAbiParameters, encodeEventTopics, parseAbiItem } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { freshHome, ownFields, raisesInForce } from "./helpers.js";

const home = freshHome();
const { initWallet } = await import("../src/wallet.js");
const { setPolicy: setPolicyAt } = await import("../src/policy.js");
const setPolicy = raisesInForce(setPolicyAt);
const { pay, quoteX402 } = await import("../src/x402.js");
const { entries } = await import("../src/ledger.js");
const { getChain } = await import("../src/chains.js");
const { createSellServer } = await import("../src/sell/server.js");
const { priceUnits, requirementsFor, payToFor, bazaarExtension } = await import("../src/sell/offer.js");
const { execWork, fileWork, proxyWork, splitCommand } = await import("../src/sell/work.js");
const { facilitatorUrl, facilitatorKey } = await import("../src/sell/facilitator.js");
const { createLimiter } = await import("../src/sell/limit.js");
const { lookOnChain } = await import("../src/sell/resolve.js");
const { checkEnvNames } = await import("../src/sell/work.js");
const { sales, summary, salesFile, record } = await import("../src/sell/ledger.js");

const ROOT = new URL("../", import.meta.url);
const BIN = fileURLToPath(new URL("bin/sato-agent.js", ROOT));
const PAY_TO = "0x1111111111111111111111111111111111111111";
const FEE_PAYER = (await generateKeyPairSigner()).address;
const SOL_PAY_TO = (await generateKeyPairSigner()).address;
const EVM = ["base", "arbitrum", "polygon"];
const TX = `0x${"ab".repeat(32)}`;
const work = mkdtempSync(join(tmpdir(), "sato-agent-sell-"));
const account = privateKeyToAccount(generatePrivateKey()); // the buyer's throwaway key
let signer; // the buyer's throwaway Solana key
let wallet;

// --- the stand-in facilitator ---------------------------------------------------------------------------------------------------
const calls = []; // { path, body }
let onVerify;
let onSettle;
let facilitator;
let facilitatorServer;
let rpcServer;

const listen = async (server) => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${server.address().port}`;
};
const answer = (res, status, data) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(typeof data === "string" ? data : JSON.stringify(data));
};
const readAll = async (req) => {
  let text = "";
  for await (const c of req) text += c;
  return text;
};

function mintAccount() {
  const b = Buffer.alloc(82);
  b.writeUInt32LE(1, 0);
  Buffer.alloc(32, 5).copy(b, 4);
  b.writeBigUInt64LE(1_000_000_000_000n, 36);
  b[44] = 6;
  b[45] = 1;
  return b;
}
const rpcResult = {
  getAccountInfo: () => ({ context: { slot: 1 }, value: { data: [mintAccount().toString("base64"), "base64"], executable: false, lamports: 1461600, owner: TOKEN_PROGRAM_ADDRESS, rentEpoch: 0, space: 82 } }),
  getLatestBlockhash: () => ({ context: { slot: 1 }, value: { blockhash: getBase58Decoder().decode(new Uint8Array(32).fill(7)), lastValidBlockHeight: 1_000_150 } }),
  isBlockhashValid: () => ({ context: { slot: 1 }, value: true }),
  getBlockHeight: () => 1_000_000,
};

before(async () => {
  const supported = { kinds: [...EVM.map((c) => ({ x402Version: 2, scheme: "exact", network: getChain(c).x402.caip2 })), { x402Version: 2, scheme: "exact", network: getChain("solana").x402.caip2, extra: { feePayer: FEE_PAYER } }] };
  facilitatorServer = createServer(async (req, res) => {
    const path = req.url;
    if (path === "/supported") return answer(res, 200, supported);
    const body = JSON.parse(await readAll(req));
    calls.push({ path, body, agent: req.headers["user-agent"] });
    return path === "/verify" ? onVerify(res, body) : onSettle(res, body);
  });
  facilitator = await listen(facilitatorServer);
  rpcServer = createServer(async (req, res) => {
    const { id, method } = JSON.parse(await readAll(req));
    answer(res, 200, rpcResult[method] ? { jsonrpc: "2.0", id, result: rpcResult[method]() } : { jsonrpc: "2.0", id, error: { code: -32601, message: "not served" } });
  });
  process.env.SATO_AGENT_SOLANA_RPC = await listen(rpcServer);
  wallet = initWallet();
  signer = await generateKeyPairSigner();
  setPolicy({ chains: "base,arbitrum,polygon,solana", perTx: "1", perDay: "1000" });
});

const servers = [];
after(() => {
  for (const s of [facilitatorServer, rpcServer, ...servers]) {
    s.closeAllConnections();
    s.close();
  }
});

beforeEach(() => {
  calls.length = 0;
  writeFileSync(salesFile(), "");
  onVerify = (res) => answer(res, 200, { isValid: true });
  onSettle = (res, body) => answer(res, 200, { success: true, transaction: TX, network: body.paymentRequirements.network });
});

// --- helpers ---------------------------------------------------------------------------------------------------------------------
const soldFile = join(work, "report.txt");
writeFileSync(soldFile, "the sold report");

async function seller({ chain = "base", price = "0.01", sold = fileWork(soldFile), maxPerDay = null, discoverable = false, publicUrl = null, name, description, ...options } = {}) {
  const payTo = chain === "solana" ? SOL_PAY_TO : PAY_TO;
  const requirements = requirementsFor({ chain, units: priceUnits(price), payTo, feePayer: chain === "solana" ? FEE_PAYER : undefined });
  const log = [];
  const server = createSellServer({ offer: { chain, requirements, discoverable, publicUrl, name, description }, work: sold, facilitator, maxPerDay, log: (l) => log.push(l), ...options });
  servers.push(server);
  return { url: `${await listen(server)}/`, requirements, log };
}

/** The kit's own buyer. `sent` collects the payment header it sent. */
async function buy(url, chain = "base", { sent = [], method = "GET", body, headers } = {}) {
  const fetchImpl = async (input, init) => {
    const request = new Request(input, init);
    const header = request.headers.get("payment-signature");
    if (header) sent.push(header);
    return fetch(request);
  };
  const keys = chain === "solana" ? { signer } : { account };
  return pay(url, { chain, method, body, headers, fetchImpl, ...keys });
}
/** A buy whose outcome is read from the seller's side: the buyer may throw when it got no goods. */
const attempt = (...args) => buy(...args).then((r) => r, (e) => e);

const resend = async (url, header, init = {}) => {
  const res = await fetch(url, { ...init, headers: { "payment-signature": header, ...init.headers } });
  return { status: res.status, text: await res.text(), settlement: res.headers.get("payment-response") };
};
const decode = (header) => JSON.parse(Buffer.from(header, "base64").toString("utf8"));
const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64");
const paths = () => calls.map((c) => c.path);

/** A command that sells a line of text and leaves a mark each time it runs. */
function marked(name, script = "process.stdin.on('data',d=>process.stdout.write('got:'+d));process.stdin.on('end',()=>process.stdout.write('done'))") {
  const mark = join(work, `${name}.ran`);
  const file = join(work, `${name}.mjs`);
  writeFileSync(file, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(mark)}, "x");\n${script}\n`);
  return { sold: execWork([process.execPath, file]), runs: () => (existsSync(mark) ? readFileSync(mark, "utf8").length : 0) };
}

// --- the offer -------------------------------------------------------------------------------------------------------------------
for (const chain of [...EVM, "solana"]) {
  test(`${chain}: an unpaid request gets a 402 offer that the kit's own buyer parser accepts`, async () => {
    const { url, requirements } = await seller({ chain, name: "Daily report", description: "One report" });
    const res = await fetch(url);
    assert.equal(res.status, 402);
    const required = decode(res.headers.get("payment-required"));
    assert.deepEqual(await res.json(), required);
    assert.equal(required.x402Version, 2);
    assert.deepEqual(required.accepts, [requirements]);
    assert.deepEqual(required.resource, { url, description: "One report", mimeType: "text/plain", serviceName: "Daily report" });
    assert.equal(required.extensions, undefined, "no discovery metadata unless asked");
    const c = getChain(chain);
    assert.deepEqual(requirements, {
      scheme: "exact",
      network: c.x402.caip2,
      amount: "10000",
      asset: c.stables.USDC.address ?? c.stables.USDC.mint,
      payTo: chain === "solana" ? SOL_PAY_TO : PAY_TO,
      maxTimeoutSeconds: 120,
      extra: chain === "solana" ? { feePayer: FEE_PAYER } : { name: "USD Coin", version: "2" },
    });
    const quote = await quoteX402(url, { chain, ...(chain === "solana" ? { signer } : { account }) });
    assert.deepEqual(quote.refusals, []);
    assert.equal(quote.offers.length, 1);
    assert.equal(quote.offers[0].usd, 0.01);
    assert.equal(quote.offers[0].amount_atomic, "10000");
    assert.deepEqual(paths(), [], "nothing is asked of the facilitator for an offer");
  });

  test(`${chain}: a paid request is verified, delivered and settled, and recorded once`, async () => {
    const { url, requirements } = await seller({ chain });
    const sent = [];
    const spentBefore = entries().length;
    const paid = await buy(url, chain, { sent });
    assert.equal(paid.status, 200, JSON.stringify(paid));
    assert.match(JSON.stringify(paid), /the sold report/);
    assert.deepEqual(paths(), ["/verify", "/settle"]);
    assert.match(calls[0].agent, /^sato-agent\//);
    for (const c of calls) {
      assert.equal(c.body.x402Version, 2);
      assert.deepEqual(c.body.paymentRequirements, requirements);
      assert.deepEqual(c.body.paymentPayload, decode(sent[0]));
    }
    const [sale] = sales();
    assert.equal(sale.status, "settled");
    assert.equal(sale.chain, chain);
    assert.equal(sale.amount_atomic, "10000");
    assert.equal(sale.tx, TX);
    if (chain !== "solana") assert.equal(sale.payer, account.address);
    const text = readFileSync(salesFile(), "utf8");
    const { payload } = decode(sent[0]);
    assert.ok(!text.includes(payload.signature ?? payload.transaction), "the signed payment is not kept");
    assert.ok(entries().length > spentBefore && entries().every((e) => !["hold", "sale", "release"].includes(e.type)), "the buyer's spend is in the spending ledger; no line of the seller's is");

    const again = await resend(url, sent[0]);
    assert.equal(again.status, 402);
    assert.match(again.text, /already used/);
    assert.ok(!again.text.includes("the sold report"));
    assert.deepEqual(paths(), ["/verify", "/settle"], "a replay asks the facilitator nothing");
    assert.equal(sales().length, 1);
  });
}

test("solana: a replay with other signature bytes is the same payment", async () => {
  const { url } = await seller({ chain: "solana" });
  const sent = [];
  assert.equal((await buy(url, "solana", { sent })).status, 200);
  const payload = decode(sent[0]);
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(payload.payload.transaction));
  const signatures = Object.fromEntries(Object.keys(tx.signatures).map((k) => [k, new Uint8Array(64).fill(1)]));
  payload.payload.transaction = getBase64Decoder().decode(getTransactionEncoder().encode({ ...tx, signatures }));
  const again = await resend(url, encode(payload));
  assert.equal(again.status, 402);
  assert.match(again.text, /already used/);
  const appended = decode(sent[0]);
  appended.payload.transaction = Buffer.concat([Buffer.from(appended.payload.transaction, "base64"), Buffer.from([0])]).toString("base64");
  assert.equal((await resend(url, encode(appended))).status, 400);
});

// --- when something is wrong -----------------------------------------------------------------------------------------------------
test("verify fails: 402, no work, no settle, and the same payment may be tried again", async () => {
  onVerify = (res) => answer(res, 200, { isValid: false, invalidReason: "insufficient_funds" });
  const { sold, runs } = marked("verify-fails");
  const { url } = await seller({ sold });
  const sent = [];
  await attempt(url, "base", { sent });
  assert.equal(runs(), 0);
  assert.deepEqual(paths(), ["/verify"]);
  assert.deepEqual(sales(), []);
  const again = await resend(url, sent[0]);
  assert.equal(again.status, 402);
  assert.match(again.text, /insufficient_funds/);
});

test("no verdict from the facilitator: 503, no work, nothing kept against the payment", async () => {
  onVerify = (res) => answer(res, 500, "oops");
  const { sold, runs } = marked("no-verdict");
  const { url } = await seller({ sold });
  const sent = [];
  await attempt(url, "base", { sent });
  assert.equal(runs(), 0);
  assert.deepEqual(sales(), []);
  onVerify = (res) => answer(res, 200, { isValid: true });
  assert.equal((await resend(url, sent[0])).status, 200);
});

test("an isValid that comes with an error status is not a yes", async () => {
  onVerify = (res) => answer(res, 402, { isValid: true });
  const { sold, runs } = marked("error-status");
  const { url } = await seller({ sold });
  await attempt(url);
  assert.equal(runs(), 0);
  assert.deepEqual(paths(), ["/verify"]);
});

test("work fails: no settle, recorded refunded-n/a, and the payment is used up", async () => {
  const { sold, runs } = marked("work-fails", "process.exit(3)");
  const { url } = await seller({ sold });
  const sent = [];
  await attempt(url, "base", { sent });
  assert.equal(runs(), 1);
  assert.deepEqual(paths(), ["/verify"]);
  assert.equal(sales()[0].status, "refunded-n/a");
  assert.match(sales()[0].reason, /code 3/);
  assert.equal((await resend(url, sent[0])).status, 402);
  assert.equal(runs(), 1);
});

test("settle fails: the result is withheld, the buyer is told it was not paid, recorded settle_failed", async () => {
  onSettle = (res, body) => answer(res, 200, { success: false, errorReason: "insufficient_funds", transaction: "", network: body.paymentRequirements.network });
  const { url } = await seller();
  const sent = [];
  await attempt(url, "base", { sent });
  assert.equal(sales()[0].status, "settle_failed");
  assert.equal(sales()[0].outcome_unknown, false);
  assert.deepEqual(summary().totals, []);

  writeFileSync(salesFile(), "");
  const res = await resend(url, sent[0]);
  assert.equal(res.status, 402);
  assert.equal(JSON.parse(res.text).paid, false);
  assert.ok(!res.text.includes("the sold report"));
  assert.equal(decode(res.settlement).success, false);
});

for (const [name, reply] of [
  ["no JSON", (res) => answer(res, 502, "bad gateway")],
  ["settlement_pending", (res, body) => answer(res, 200, { success: false, errorReason: "settlement_pending", transaction: TX, network: body.paymentRequirements.network })],
  ["success without a transaction", (res, body) => answer(res, 200, { success: true, transaction: "", network: body.paymentRequirements.network })],
  ["a failure that names a transaction", (res, body) => answer(res, 200, { success: false, errorReason: "unexpected_settle_error", transaction: TX, network: body.paymentRequirements.network })],
  ["success on another network", (res) => answer(res, 200, { success: true, transaction: TX, network: "eip155:1" })],
]) {
  test(`settle unclear (${name}): the result is withheld and the outcome is called unknown, not unpaid`, async () => {
    onSettle = reply;
    const { url } = await seller();
    const sent = [];
    await attempt(url, "base", { sent });
    assert.equal(sales()[0].status, "settle_failed");
    assert.equal(sales()[0].outcome_unknown, true);
    writeFileSync(salesFile(), "");
    const res = await resend(url, sent[0]);
    assert.equal(res.status, 503);
    assert.equal(JSON.parse(res.text).paid, null);
    assert.ok(!res.text.includes("the sold report"));
  });
}

test("another amount, asset, payee or network is refused before the facilitator is asked and before any work", async () => {
  const { sold, runs } = marked("wrong-terms");
  const { url } = await seller({ sold });
  const sent = [];
  const other = await seller({ price: "0.02" });
  await attempt(other.url, "base", { sent });
  calls.length = 0;
  writeFileSync(salesFile(), "");
  const good = decode(sent[0]);
  const wrong = await resend(url, sent[0]);
  assert.equal(wrong.status, 402);
  assert.match(wrong.text, /another amount/);
  const base = { ...good, accepted: { ...good.accepted, amount: "10000" } };
  for (const [what, change] of [
    ["amount", (p) => p],
    ["asset", (p) => (p.accepted.asset = getChain("arbitrum").stables.USDC.address)],
    ["payTo", (p) => (p.accepted.payTo = "0x2222222222222222222222222222222222222222")],
    ["network", (p) => (p.accepted.network = "eip155:42161")],
    ["payTo", (p) => (p.payload.authorization = { ...p.payload.authorization, value: "10000", to: "0x2222222222222222222222222222222222222222" })],
    ["expired", (p) => (p.payload.authorization = { ...p.payload.authorization, value: "10000", validBefore: String(Math.floor(Date.now() / 1000) + 2) })],
  ]) {
    const p = structuredClone(base);
    change(p);
    const res = await resend(url, encode(p));
    assert.equal(res.status, 402, what);
    assert.match(res.text, new RegExp(what), what);
  }
  for (const header of ["not base64!", encode("text"), encode({ x402Version: 1 }), encode({ x402Version: 2, accepted: base.accepted, payload: {} })]) {
    assert.ok([400, 402].includes((await resend(url, header)).status));
  }
  assert.deepEqual(paths(), []);
  assert.equal(runs(), 0);
  assert.deepEqual(sales(), []);
});

test("--max-per-day: past it, 429 before anything is signed or asked; a payment that did not verify does not count", async () => {
  const { url } = await seller({ maxPerDay: 1 });
  onVerify = (res) => answer(res, 200, { isValid: false });
  await attempt(`${url}?n=1`);
  onVerify = (res) => answer(res, 200, { isValid: true });
  const sent = [];
  assert.equal((await buy(`${url}?n=2`, "base", { sent })).status, 200);
  calls.length = 0;
  const res = await fetch(url);
  assert.equal(res.status, 429);
  assert.equal((await resend(url, sent[0])).status, 429);
  assert.deepEqual(paths(), []);
});

test("two requests with one payment at the same moment: one is served", async () => {
  const { sold, runs } = marked("twice");
  const { url } = await seller({ sold });
  const sent = [];
  onVerify = (res) => answer(res, 500, "no");
  await attempt(url, "base", { sent });
  onVerify = (res) => answer(res, 200, { isValid: true });
  const both = await Promise.all([resend(url, sent[0]), resend(url, sent[0])]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 402]);
  assert.equal(runs(), 1);
});

test("a ledger line that cannot be read stops new sales: it could be the one that says a payment was used", async () => {
  const { url } = await seller();
  writeFileSync(salesFile(), "not json\nnor this\n");
  const sent = [];
  await attempt(url, "base", { sent });
  assert.deepEqual(paths(), []);
});

// --- what is sold ----------------------------------------------------------------------------------------------------------------
test("--exec reads the body on stdin and nothing of the request reaches a command line or a shell", async () => {
  const { sold } = marked("stdin", "let t='';process.stdin.on('data',d=>t+=d);process.stdin.on('end',()=>process.stdout.write(JSON.stringify({in:t,args:process.argv.slice(2)})))");
  const got = await sold.run({ body: Buffer.from("$(touch /tmp/nope); `id` | cat"), method: "POST", query: "?a=;rm", timeoutMs: 20_000 });
  assert.equal(got.ok, true);
  assert.equal(got.type, "application/json");
  assert.deepEqual(JSON.parse(got.body), { in: "$(touch /tmp/nope); `id` | cat", args: [] });
  assert.deepEqual(splitCommand(`python3 "my script.py" --x 'a b' ""`), ["python3", "my script.py", "--x", "a b", ""]);
  assert.throws(() => splitCommand(`a "b`), /not closed/);
  assert.throws(() => splitCommand("   "), /empty/);
  assert.throws(() => splitCommand(`cat ${join(home, "wallet.json")}`), /never sold/);
  const slow = execWork([process.execPath, "-e", "setTimeout(()=>{},60000)"]);
  assert.deepEqual(await slow.run({ body: Buffer.alloc(0), timeoutMs: 200 }), { ok: false, reason: "the command took too long" });
});

test("--file never sells from this agent's folder, directly or through a link", () => {
  assert.throws(() => fileWork(join(home, "wallet.json")), /never sold/);
  const link = join(work, "innocent.txt");
  symlinkSync(join(home, "wallet.json"), link);
  assert.throws(() => fileWork(link), /never sold/);
  const other = join(work, ".sato-agent-two");
  mkdirSync(other);
  writeFileSync(join(other, "wallet.json"), "{}");
  assert.throws(() => fileWork(join(other, "wallet.json")), /never sold/);
  assert.throws(() => fileWork(join(work, "missing")), /no file/);
});

test("--proxy is a server on this computer only, and gets the body and query but no payment header", async () => {
  for (const bad of ["https://127.0.0.1:1/", "http://example.com/", "http://10.0.0.1/", "http://u:p@127.0.0.1/", "nonsense"]) assert.throws(() => proxyWork(bad), /--proxy/);
  let got;
  const behind = createServer(async (req, res) => {
    got = { url: req.url, method: req.method, headers: req.headers, body: await readAll(req) };
    answer(res, 200, { answer: 42 });
  });
  servers.push(behind);
  const at = await listen(behind);
  const { url } = await seller({ sold: proxyWork(`${at}/api?fixed=1`) });
  const override = "&fixed=2";
  const paid = await buy(`${url}?q=7${override}`, "base", { method: "POST", body: '{"n":1}', headers: { "content-type": "application/json", authorization: "Bearer buyer-secret" } });
  assert.equal(paid.status, 200);
  assert.equal(got.url, "/api?fixed=1&q=7");
  assert.equal(got.body, '{"n":1}');
  for (const header of ["payment-signature", "authorization", "cookie"]) assert.equal(got.headers[header], undefined, header);
});

test("--discoverable: the offer carries the Bazaar metadata and the buyer sends it back to the facilitator", async () => {
  const { url } = await seller({ discoverable: true, publicUrl: "https://seller.example/report", name: "Daily report" });
  const required = decode((await fetch(url)).headers.get("payment-required"));
  assert.equal(required.resource.url, "https://seller.example/report");
  assert.deepEqual(required.extensions.bazaar, bazaarExtension({ method: "GET", outputType: "text" }));
  assert.equal((await buy(url)).status, 200);
  assert.deepEqual(calls[1].body.paymentPayload.extensions, required.extensions);
});

// --- the ledger and the command line ---------------------------------------------------------------------------------------------
test("status totals are per chain and asset, never added across chains", async () => {
  for (const chain of ["base", "base", "arbitrum"]) {
    const { url } = await seller({ chain });
    assert.equal((await buy(`${url}?n=${calls.length}`, chain)).status, 200);
  }
  const s = summary();
  assert.deepEqual(s.totals, [
    { chain: "base", asset: "USDC", settled: 2, amount: "0.02" },
    { chain: "arbitrum", asset: "USDC", settled: 1, amount: "0.01" },
  ]);
  assert.equal(s.sales, 3);
  assert.equal(s.failures.length, 0);
  record(sales()[0].id, "settle_failed", { reason: "later" });
  assert.equal(summary().failures.length, 1);
});

test("--facilitator is https, or http on this computer", () => {
  assert.equal(facilitatorUrl(undefined, {}), null, "there is no built-in facilitator");
  assert.equal(facilitatorUrl(undefined, { SATO_AGENT_X402_FACILITATOR: "https://x.example/f/" }), "https://x.example/f");
  assert.equal(facilitatorUrl("https://flag.example", { SATO_AGENT_X402_FACILITATOR: "https://env.example" }), "https://flag.example", "the flag wins");
  assert.throws(() => facilitatorUrl(undefined, { SATO_AGENT_X402_FACILITATOR: "http://facilitator.example" }), /SATO_AGENT_X402_FACILITATOR must be https/);
  assert.equal(facilitatorUrl("http://127.0.0.1:9/x402/"), "http://127.0.0.1:9/x402");
  for (const bad of ["http://facilitator.example", "ftp://x", "https://u:p@x.example", "https://x.example/?key=1", "x"]) assert.throws(() => facilitatorUrl(bad), /--facilitator/);
});

const env = () => ({ PATH: process.env.PATH, HOME: work, TMPDIR: process.env.TMPDIR, SATO_AGENT_HOME: home });
/** The CLI, run to its end. Asynchronous: the stand-in facilitator is in this process. */
const cli = (args, { preload = [], more = {} } = {}) => {
  const child = spawn(process.execPath, [...preload, BIN, ...args], { env: { ...env(), ...more }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const ended = new Promise((r) => child.on("close", (status) => r({ status, stdout, stderr })));
  return { child, ended, said: () => stdout + stderr };
};

test("`sell offer --json` prints the offer, paid to this agent's own address unless --to", async () => {
  const r = await cli(["sell", "offer", "--price", "0.25", "--chain", "base", "--json"]).ended;
  assert.equal(r.status, 0, r.stderr);
  const got = ownFields(r.stdout);
  assert.equal(got.pay_to, wallet.base);
  assert.deepEqual(got.offer.accepts[0].amount, "250000");
  assert.deepEqual(decode(got.payment_required_header), got.offer);
  assert.equal(got.price, "0.25");
  const solana = await cli(["sell", "offer", "--price", "1", "--chain", "solana", "--facilitator", facilitator, "--json"]).ended;
  assert.equal(ownFields(solana.stdout).pay_to, wallet.solana);
  assert.equal(ownFields(solana.stdout).offer.accepts[0].extra.feePayer, FEE_PAYER);
  const to = await cli(["sell", "offer", "--price", "1", "--chain", "base", "--to", PAY_TO, "--json"]).ended;
  assert.equal(ownFields(to.stdout).pay_to, PAY_TO);
  assert.equal(payToFor("base"), wallet.base);
});

test("`sell` refuses what it cannot do, and its flags belong to it alone", async () => {
  for (const [args, code, words] of [
    [["sell"], 2, /serve/],
    [["sell", "offer", "--chain", "base"], 2, /--price/],
    [["sell", "offer", "--price", "0", "--chain", "base"], 2, /more than 0/],
    [["sell", "offer", "--price", "0.0000001", "--chain", "base"], 2, /6 decimals/],
    [["sell", "offer", "--price", "1", "--chain", "bnb"], 2, /--chain/],
    [["sell", "offer", "--price", "1", "--chain", "base", "--to", "0x12"], 2, /--to/],
    [["sell", "offer", "--price", "1", "--chain", "base", "--discoverable"], 2, /--public-url/],
    [["sell", "offer", "--price", "1", "--chain", "base", "--discoverable", "--public-url", "https://127.0.0.1/x"], 2, /--public-url/],
    [["sell", "serve", "--price", "1", "--chain", "base"], 2, /exactly one/],
    [["sell", "serve", "--price", "1", "--chain", "base", "--file", soldFile, "--exec", "true"], 2, /exactly one/],
    [["sell", "serve", "--price", "1", "--chain", "base", "--file", soldFile, "--host", "example.com"], 2, /--host/],
    [["sell", "serve", "--price", "1", "--chain", "base", "--file", join(home, "wallet.json")], 1, /never sold/],
    [["sell", "serve", "--price", "1", "--chain", "base", "--file", soldFile, "--facilitator", "http://127.0.0.1:1"], 1, /Nothing was started/],
    [["balance", "--price", "1"], 2, /for `sell` only/],
  ]) {
    const r = await cli(args).ended;
    assert.equal(r.status, code, `${args.join(" ")}: ${r.stderr}`);
    assert.match(r.stderr, words, args.join(" "));
  }
});

test("`sell serve` sells on 127.0.0.1 without ever loading the wallet or reading its file", { timeout: 60_000 }, async () => {
  const log = join(work, "serve.log");
  // The recorder answers no request itself; the stand-in facilitator is on this computer, so those requests are let through.
  const js = (code) => ["--import", `data:text/javascript,${encodeURIComponent(code)}`];
  const keep = js("globalThis.__real = globalThis.fetch");
  const local = js("const stub = globalThis.fetch; globalThis.fetch = (u, i) => (String(u).startsWith('http://127.0.0.1:') ? globalThis.__real(u, i) : stub(u, i))");
  const run = cli(["sell", "serve", "--price", "0.01", "--chain", "base", "--file", soldFile, "--port", "0", "--facilitator", facilitator, "--max-per-day", "5", "--json"], {
    preload: [...keep, "--import", new URL("./stubs/record-run.mjs", import.meta.url).href, ...local],
    more: { SATO_TEST_RUN_LOG: log, SATO_TEST_WATCH: home },
  });
  try {
    let url;
    for (let i = 0; i < 600 && !url; i++) {
      url = /Selling on (http:\S+) :/.exec(run.said())?.[1];
      if (!url) await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(url, run.said());
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    assert.match(run.said(), new RegExp(wallet.base));
    assert.equal((await buy(url)).status, 200);
    run.child.kill("SIGINT");
    const r = await run.ended;
    assert.equal(r.status, 0, r.stderr);
    assert.equal(ownFields(r.stdout).stopped, true);
  } finally {
    run.child.kill("SIGKILL");
  }
  const lines = readFileSync(log, "utf8").split("\n");
  const loaded = lines.filter((l) => l.startsWith("load ") && !l.includes("/node_modules/"));
  assert.ok(loaded.some((l) => l.endsWith("/src/sell/server.js")), "the recorder saw the run");
  // The files of the kit that can reach a private key (test/stop-sites.test.js keeps that list).
  for (const file of ["wallet", "base", "solana", "x402", "x402-solana", "bitrefill", "checkout", "referral-names", "purchase-solana", "cli/sign", "perps/setup", "send/solana", "swap/solana"]) assert.ok(!loaded.some((l) => l.endsWith(`/src/${file}.js`)), `loads src/${file}.js`);
  const files = lines.filter((l) => l.startsWith("file "));
  assert.ok(files.some((l) => l.includes("integrity.json")), "the address comes from the seal");
  assert.deepEqual(files.filter((l) => l.includes("wallet.json") && !l.startsWith("file existsSync ")), []);
  const status = await cli(["sell", "status", "--json"]).ended;
  assert.deepEqual(ownFields(status.stdout).totals, [{ chain: "base", asset: "USDC", settled: 1, amount: "0.01" }]);
});

// --- the facilitator is the owner's choice ---------------------------------------------------------------------------------------
test("`sell serve` picks no facilitator: without one it refuses and says where to find one; the variable names one", async () => {
  const sell = ["--price", "1", "--chain", "base", "--file", soldFile, "--json"];
  const none = await cli(["sell", "serve", ...sell]).ended;
  assert.equal(none.status, 2, none.stderr);
  for (const words of [/SATO_AGENT_X402_FACILITATOR/, /--facilitator/, /docs\/sell\.md/, /onchain_agent_get_x402_facilitators/]) assert.match(none.stdout + none.stderr, words);
  const solana = await cli(["sell", "offer", "--price", "1", "--chain", "solana", "--json"]).ended;
  assert.equal(solana.status, 2, "a Solana offer needs the facilitator's fee payer");
  const named = await cli(["sell", "offer", "--price", "1", "--chain", "solana", "--json"], { more: { SATO_AGENT_X402_FACILITATOR: facilitator } }).ended;
  assert.equal(ownFields(named.stdout).offer.accepts[0].extra.feePayer, FEE_PAYER);
  for (const file of readdirSync(new URL("src/sell/", ROOT))) assert.doesNotMatch(readFileSync(new URL(`src/sell/${file}`, ROOT), "utf8"), /payai|x402\.org\/facilitator|cdp\.coinbase|dexter\.cash/i, `${file} names a facilitator of its own`);
});

test("the facilitator's key goes to it in the Authorization header and shows nowhere else, even when it is echoed back", async () => {
  const KEY = "fk_live_0123456789abcdefSECRET";
  assert.equal(facilitatorKey({}), null);
  assert.equal(facilitatorKey({ SATO_AGENT_X402_FACILITATOR_KEY: KEY }), KEY);
  for (const bad of ["short", "has a space in it", "line\nbreak-0000"]) {
    assert.throws(() => facilitatorKey({ SATO_AGENT_X402_FACILITATOR_KEY: bad }), (e) => !e.message.includes(bad));
  }
  const seen = [];
  const paid = await seller({ facilitatorKey: KEY });
  const answers = [];
  const look = async (header) => {
    const r = await resend(paid.url, header);
    answers.push(r.text, r.settlement && JSON.stringify(decode(r.settlement)));
  };
  /** A signed payment that the seller has not taken: the facilitator gives no verdict while it is made. */
  let made = 0; // the kit's buyer will not sign the same request twice
  const header = async () => {
    const [verdict, then] = [onVerify, []];
    onVerify = (res) => answer(res, 500, "no");
    await attempt(`${paid.url}?n=${++made}`, "base", { sent: then });
    onVerify = verdict;
    return then[0];
  };
  const auth = (res) => seen.push(res.req.headers.authorization);
  onVerify = (res) => (auth(res), answer(res, 200, { isValid: false, invalidReason: `bad key ${KEY}`, payer: KEY }));
  await look(await header());
  onVerify = (res) => (auth(res), answer(res, 200, `<html>${KEY}`));
  await look(await header());
  onVerify = (res) => (auth(res), answer(res, 200, { isValid: true, payer: `p-${KEY}` }));
  onSettle = (res) => (auth(res), answer(res, 200, { success: false, transaction: `0x${KEY}`, errorReason: `refused for ${KEY}` }));
  await look(await header());
  onSettle = (res, body) => (auth(res), answer(res, 200, { success: true, transaction: `0x${KEY}`, network: body.paymentRequirements.network }));
  await look(await header());
  assert.ok(seen.length >= 4 && seen.every((a) => a === `Bearer ${KEY}`), JSON.stringify(seen));
  const everything = [readFileSync(salesFile(), "utf8"), JSON.stringify(summary()), ...paid.log, ...answers].join("\n");
  assert.match(everything, /\[key\]/, "the echo was read and the key taken out of it");
  assert.ok(!everything.includes(KEY));
  const more = { SATO_AGENT_X402_FACILITATOR_KEY: KEY };
  for (const args of [["sell", "status"], ["sell", "status", "--json"], ["sell", "offer", "--price", "1", "--chain", "solana", "--facilitator", facilitator, "--json"], ["sell", "serve", "--price", "1", "--chain", "base", "--file", soldFile, "--facilitator", "http://127.0.0.1:1", "--json"]]) {
    const r = await cli(args, { more }).ended;
    assert.ok(!(r.stdout + r.stderr).includes(KEY), args.join(" "));
  }
});

// --- requests that bring no money ------------------------------------------------------------------------------------------------
test("the limiter counts each address and all of them together, a minute at a time", () => {
  let at = 1_000;
  const limiter = createLimiter({ perMinute: 2, now: () => at });
  assert.ok(limiter.take("a") && limiter.take("a"));
  assert.equal(limiter.take("a"), null);
  for (const who of ["b", "c", "d"]) assert.ok(limiter.take(who) && limiter.take(who));
  assert.equal(limiter.take("e"), null, "8 in all");
  assert.equal(limiter.retryAfter(), 60);
  at += 60_000;
  const back = limiter.take("a");
  back();
  assert.ok(limiter.take("a") && limiter.take("a"), "one taken back does not count");
});

test("unpaid requests and refused payments past the limit get 429 before the facilitator; refusals are written once a minute", async () => {
  const unpaid = await seller({ maxUnpaidPerMinute: 2 });
  assert.deepEqual([(await fetch(unpaid.url)).status, (await fetch(unpaid.url)).status], [402, 402]);
  const slowed = await fetch(unpaid.url);
  assert.equal(slowed.status, 429);
  assert.ok(Number(slowed.headers.get("retry-after")) > 0);

  const { url } = await seller({ maxUnpaidPerMinute: 4 });
  onVerify = (res) => answer(res, 200, { isValid: false, invalidReason: "insufficient_funds" });
  const sent = [];
  await attempt(url, "base", { sent });
  const statuses = [];
  for (let i = 0; i < 5; i++) statuses.push((await resend(url, sent[0])).status);
  assert.deepEqual(statuses, [402, 402, 402, 429, 429]);
  assert.equal(paths().filter((p) => p === "/verify").length, 4, "nothing past the limit reaches the facilitator");
  const lines = readFileSync(salesFile(), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.type), ["refused"], "one line for that payer this minute");
  assert.equal(lines[0].reason, "insufficient_funds");
});

test("a payment that verifies takes nothing from the limit for refused ones", async () => {
  const { url } = await seller({ maxUnpaidPerMinute: 3 });
  for (let i = 0; i < 3; i++) assert.equal((await buy(`${url}?n=${i}`)).status, 200);
  assert.equal((await fetch(url)).status, 429, "three unpaid requests are used");
  assert.deepEqual([(await resend(url, "junk")).status, (await resend(url, "junk")).status, (await resend(url, "junk")).status, (await resend(url, "junk")).status], [400, 400, 400, 429]);
});

// --- what a sold command finds ---------------------------------------------------------------------------------------------------
test("--exec sees PATH, LANG, a HOME of its own and what --env names, and nothing else", async () => {
  process.env.SATO_TEST_SECRET = "not-for-the-command";
  process.env.SATO_TEST_NAMED = "named";
  const file = join(work, "env.mjs");
  writeFileSync(file, "process.stdout.write(JSON.stringify({ ...process.env, homeFiles: (await import('node:fs')).readdirSync(process.env.HOME) }))");
  const run = async (options) => JSON.parse((await execWork([process.execPath, file], options).run({ body: Buffer.alloc(0), timeoutMs: 20_000 })).body);
  try {
    const bare = await run();
    const allowed = ["PATH", "LANG", "HOME", "homeFiles", "__CF_USER_TEXT_ENCODING", "SystemRoot"];
    assert.deepEqual(Object.keys(bare).filter((k) => !allowed.includes(k)), []);
    assert.notEqual(bare.HOME, process.env.HOME);
    assert.deepEqual(bare.homeFiles, []);
    assert.equal(existsSync(bare.HOME), false, "the temporary HOME is removed after the run");
    const named = await run({ env: checkEnvNames(["SATO_TEST_NAMED"]) });
    assert.deepEqual([named.SATO_TEST_NAMED, named.SATO_TEST_SECRET], ["named", undefined]);
    assert.throws(() => checkEnvNames(["SATO_AGENT_X402_FACILITATOR_KEY"], { SATO_AGENT_X402_FACILITATOR_KEY: "k" }), /goes to the facilitator only/);
    assert.throws(() => checkEnvNames(["NOT_SET_HERE"], {}), /not set here/);
    assert.throws(() => checkEnvNames(["A=b"], {}), /name of a variable/);
  } finally {
    delete process.env.SATO_TEST_SECRET;
    delete process.env.SATO_TEST_NAMED;
  }
  const bad = await cli(["sell", "serve", "--price", "1", "--chain", "base", "--file", soldFile, "--env", "PATH"]).ended;
  assert.equal(bad.status, 2, bad.stderr);
});

test("`sell serve` says that `stop` does not stop it, and ends cleanly on SIGTERM", { timeout: 60_000 }, async () => {
  const run = cli(["sell", "serve", "--price", "0.01", "--chain", "base", "--file", soldFile, "--port", "0"], { more: { SATO_AGENT_X402_FACILITATOR: facilitator } });
  try {
    for (let i = 0; i < 600 && !/Stop selling/.test(run.said()); i++) await new Promise((r) => setTimeout(r, 50));
    assert.match(run.said(), /`sato-agent stop` does not stop this/);
    run.child.kill("SIGTERM");
    const r = await run.ended;
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Stopped selling\./);
  } finally {
    run.child.kill("SIGKILL");
  }
});

// --- a settlement that is unknown ------------------------------------------------------------------------------------------------
const EVENTS = {
  used: parseAbiItem("event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)"),
  canceled: parseAbiItem("event AuthorizationCanceled(address indexed authorizer, bytes32 indexed nonce)"),
  transfer: parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)"),
};

/** A sale that was verified, delivered and then got no answer about its settlement. */
async function unknownSale(chain = "base") {
  onSettle = (res) => answer(res, 502, "gateway");
  const { url, log } = await seller({ chain });
  const sent = [];
  await attempt(url, chain, { sent });
  const sale = sales().at(-1);
  assert.equal(sale.outcome_unknown, true);
  assert.ok(log.some((l) => l.includes(`sell resolve ${sale.id}`)), "the seller is told what to run");
  return { sale, payload: decode(sent[0]).payload };
}

const authLog = (sale, event, logIndex) => ({ address: sale.token, logIndex, data: "0x", topics: encodeEventTopics({ abi: [event], args: { authorizer: sale.payer, nonce: sale.nonce } }) });
const transferLog = (sale, logIndex, { to = sale.pay_to, value = BigInt(sale.amount_atomic) } = {}) => ({ address: sale.token, logIndex, topics: encodeEventTopics({ abi: [EVENTS.transfer], args: { from: sale.payer, to } }), data: encodeAbiParameters([{ type: "uint256" }], [value]) });

/** A stand-in node, one block a second from 100 s before the sale. */
function node(sale, { used = false, finalizedAt = 0, receipts = {}, logs = [], chainId = 8453, asked = [] } = {}) {
  const t0 = BigInt(Math.floor(Date.parse(sale.ts) / 1000) - 100);
  const block = (number) => ({ number, timestamp: t0 + number });
  const latest = block(1_000n);
  return {
    getChainId: async () => chainId,
    getBlock: async ({ blockTag, blockNumber }) => (blockTag === "finalized" ? { number: 150n, timestamp: finalizedAt ? BigInt(finalizedAt) : t0 + 150n } : blockTag === "latest" ? latest : block(blockNumber)),
    readContract: async () => used,
    getTransactionReceipt: async ({ hash }) => {
      if (!receipts[hash]) throw new Error("not found");
      return { status: "success", logs: receipts[hash] };
    },
    getLogs: async ({ event, fromBlock, toBlock }) => {
      asked.push({ name: event.name, fromBlock, toBlock });
      return logs.filter((l) => l.name === event.name).map((l) => ({ transactionHash: l.tx }));
    },
  };
}

test("resolve, EVM: settled only on the token's own event with the price transferred to the payee right after", async () => {
  const { sale } = await unknownSale();
  assert.match(sale.nonce, /^0x[0-9a-f]{64}$/);
  const paid = [authLog(sale, EVENTS.used, 7), transferLog(sale, 8)];
  const asked = [];
  const got = await lookOnChain(sale, { evmClient: node(sale, { used: true, logs: [{ name: "AuthorizationUsed", tx: TX }], receipts: { [TX]: paid }, asked }) });
  assert.deepEqual([got.outcome, got.tx], ["settled", TX]);
  assert.ok(asked.length && asked.every((a) => a.toBlock - a.fromBlock < 1_000n), "read in small pieces");

  const named = await lookOnChain({ ...sale, tx: TX }, { evmClient: node(sale, { receipts: { [TX]: paid } }) });
  assert.equal(named.outcome, "settled", "the transaction the facilitator named is read first");

  const found = (logs) => lookOnChain(sale, { evmClient: node(sale, { used: true, logs: [{ name: "AuthorizationUsed", tx: TX }], receipts: { [TX]: logs } }) });
  assert.equal((await found([authLog(sale, EVENTS.used, 7), transferLog(sale, 8, { to: `0x${"22".repeat(20)}` })])).outcome, "not_settled", "paid to someone else");
  assert.equal((await found([authLog(sale, EVENTS.used, 7), transferLog(sale, 8, { value: 1n })])).outcome, "not_settled", "another amount");
  assert.equal((await found([authLog(sale, EVENTS.used, 7), transferLog(sale, 12)])).outcome, "unknown", "a transfer that is not the one next to it proves nothing either way");
});

test("resolve, EVM: not_settled only when the payment can no longer happen; every doubt stays unknown", async () => {
  const { sale } = await unknownSale();
  const look = (options) => lookOnChain(sale, { evmClient: node(sale, options) });
  const early = await look({});
  assert.equal(early.outcome, "unknown");
  assert.match(early.reason, /can still be until/);
  assert.equal((await look({ finalizedAt: sale.valid_before })).outcome, "not_settled", "unused and expired at a finalized block");
  assert.equal((await look({ used: true, logs: [{ name: "AuthorizationCanceled", tx: TX }], receipts: { [TX]: [authLog(sale, EVENTS.canceled, 1)] } })).outcome, "not_settled");
  assert.equal((await look({ used: true })).outcome, "unknown", "used, and the transaction was not found");
  assert.equal((await look({ chainId: 1 })).outcome, "unknown", "a node on another network");
  const broken = await lookOnChain(sale, { evmClient: { getChainId: async () => Promise.reject(new Error("offline")) } });
  assert.deepEqual([broken.outcome, /offline/.test(broken.reason)], ["unknown", true]);
});

test("resolve, Solana: the sale's own message on the chain settles it; an expired blockhash and no trace means it did not", async () => {
  const { sale, payload } = await unknownSale("solana");
  assert.ok(sale.blockhash, "the blockhash the payment lives by is kept");
  const SIG = getBase58Decoder().decode(new Uint8Array(64).fill(3));
  const rpc = ({ history = [], err = null, valid = true, genesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" } = {}) => {
    const call = (value) => ({ send: async () => value });
    return {
      getGenesisHash: () => call(genesis),
      isBlockhashValid: () => call({ value: valid }),
      getSignaturesForAddress: () => call(history.map((s) => ({ signature: s, blockTime: BigInt(Math.floor(Date.parse(sale.ts) / 1000)) }))),
      getTransaction: (s) => call(history.includes(s) ? { transaction: [payload.transaction, "base64"], meta: { err } } : null),
    };
  };
  const later = Date.parse(sale.ts) + 600_000;
  const settled = await lookOnChain(sale, { solanaRpc: rpc({ history: [SIG] }), now: later });
  assert.deepEqual([settled.outcome, settled.tx], ["settled", SIG]);
  assert.equal((await lookOnChain(sale, { solanaRpc: rpc({ history: [SIG], err: { InstructionError: [] } }), now: later })).outcome, "not_settled");
  assert.equal((await lookOnChain(sale, { solanaRpc: rpc(), now: later })).outcome, "unknown", "the blockhash still lives");
  assert.equal((await lookOnChain(sale, { solanaRpc: rpc({ valid: false }), now: later })).outcome, "not_settled");
  assert.equal((await lookOnChain(sale, { solanaRpc: rpc({ valid: false }), now: Date.parse(sale.ts) + 10_000 })).outcome, "unknown", "too soon to say");
  assert.equal((await lookOnChain(sale, { solanaRpc: rpc({ valid: false, genesis: "devnet" }), now: later })).outcome, "unknown");
});

test("`sell status` counts what is unresolved and `sell resolve` writes what the chain shows, loading no key", { timeout: 60_000 }, async () => {
  const { sale } = await unknownSale();
  const before = ownFields((await cli(["sell", "status", "--json"]).ended).stdout);
  assert.equal(before.unresolved, 1);
  assert.equal(before.unresolved_sales[0].command, `sato-agent sell resolve ${sale.id}`);
  const text = (await cli(["sell", "status"]).ended).stdout;
  assert.match(text, /Unresolved: 1 sale/);
  assert.ok(text.includes(`sato-agent sell resolve ${sale.id}`));

  // A node that says: never used, and finalized past the authorization's end.
  const hex = (n) => `0x${n.toString(16)}`;
  const block = { number: "0x10", timestamp: hex(sale.valid_before + 60), hash: TX, transactions: [] };
  const answers = { eth_chainId: "0x2105", eth_getBlockByNumber: block, eth_call: `0x${"0".repeat(64)}` };
  const rpc = createServer(async (req, res) => {
    const one = ({ id, method }) => ({ jsonrpc: "2.0", id, result: answers[method] ?? null });
    const asked = JSON.parse(await readAll(req));
    answer(res, 200, Array.isArray(asked) ? asked.map(one) : one(asked));
  });
  servers.push(rpc);
  const log = join(work, "resolve.log");
  const js = (code) => ["--import", `data:text/javascript,${encodeURIComponent(code)}`];
  const preload = [...js("globalThis.__real = globalThis.fetch"), "--import", new URL("./stubs/record-run.mjs", import.meta.url).href, ...js("const stub = globalThis.fetch; globalThis.fetch = (u, i) => (String(u.url ?? u).startsWith('http://127.0.0.1:') ? globalThis.__real(u, i) : stub(u, i))")];
  const more = { SATO_AGENT_BASE_RPC: await listen(rpc), SATO_TEST_RUN_LOG: log, SATO_TEST_WATCH: home };
  const r = await cli(["sell", "resolve", sale.id, "--json"], { preload, more }).ended;
  assert.equal(r.status, 0, r.stderr);
  const got = ownFields(r.stdout);
  assert.deepEqual([got.outcome, got.resolved, got.sale.status, got.sale.outcome_unknown], ["not_settled", true, "not_settled", false], got.reason);
  const lines = readFileSync(log, "utf8").split("\n");
  for (const file of ["wallet", "base", "solana", "x402", "x402-solana", "reconcile", "cli/sign"]) assert.ok(!lines.some((l) => l.startsWith("load ") && l.endsWith(`/src/${file}.js`)), `loads src/${file}.js`);
  assert.deepEqual(lines.filter((l) => l.startsWith("file ") && l.includes("wallet.json")), []);
  assert.equal(summary().unresolved, 0);

  const again = ownFields((await cli(["sell", "resolve", sale.nonce, "--json"]).ended).stdout);
  assert.deepEqual([again.outcome, again.resolved], ["not_settled", false], "nothing left to look up");
  const missing = await cli(["sell", "resolve", "nope"]).ended;
  assert.equal(missing.status, 1, missing.stderr);
  assert.equal((await cli(["sell", "resolve"]).ended).status, 2);
});
