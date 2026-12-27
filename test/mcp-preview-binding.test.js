// A preview over MCP is kept on disk and its execute is held to it (src/preview.js). The tool calls run the real command in a child
// process, against the stand-ins of test/outside-world.js; every signature goes to the outside test signer, which logs each request,
// so "nothing was signed" is what the signer was asked. Nothing leaves this computer.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { decodeFunctionData, parseTransaction, parseUnits } from "viem";
import { KYBER_ROUTER_ABI } from "../src/swap/kyber-abi.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { raisesTakeEffect } from "./helpers.js";
import { folder, market, ROUTER, seen } from "./outside-world.js";

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const PRELOAD = pathToFileURL(fileURLToPath(new URL("./stubs/swap-hub-preload.mjs", import.meta.url))).href;
const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";
const PAY = { url: "https://x402.test/evm", chain: "base" };
const SEND = { chain: "base", to: A, amount: "2" };
const clean = { ...process.env };

/** A folder with an outside signer chosen for Base, the action tools on, and the variables its commands need. */
async function ready(t) {
  const f = await folder({ choose: ["evm"], ops: ["signTx", "signTypedData"], chains: "base", limits: ["--per-tx", "200", "--per-day", "1000"] });
  await f.owner("policy", "set", "--check-gate", "off");
  await f.owner("mcp", "actions", "on");
  const env = f.env();
  const terms = join(f.home, "seller.terms.json");
  Object.assign(process.env, env, { NODE_OPTIONS: `${env.NODE_OPTIONS ?? ""} --import=${PRELOAD}`, SATO_TEST_SELLER_TERMS: terms });
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!Object.hasOwn(clean, k)) delete process.env[k];
    Object.assign(process.env, clean);
  });
  raisesTakeEffect();
  return { ...f, seller: (next) => writeFileSync(terms, JSON.stringify(next)) };
}

const caller = (client) => ({ call: async (name, args = {}) => (await client.callTool({ name, arguments: args })).structuredContent });

/** A server in this process. */
async function connect(t) {
  const { buildServer } = await import("../src/mcp/server.js");
  const built = buildServer();
  const [near, far] = InMemoryTransport.createLinkedPair();
  await built.server.connect(far);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(near);
  t.after(() => client.close());
  return caller(client);
}

/** A server of its own process, as a client starts it. `close` ends it. */
async function serverProcess(t) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [BIN, "mcp"], env: { ...process.env } }));
  t.after(() => client.close().catch(() => {}));
  return { ...caller(client), close: () => client.close() };
}

const shown = (d) => JSON.stringify(d).slice(0, 1500);
const ok = (d, what = "") => (assert.equal(d.sato_agent.ok, true, `${what} ${shown(d)}`), d);
const go = (dry, args) => ({ ...args, dry_run: false, job_id: dry.mcp.job_id });

/** Refused with this rule, the signer not asked and nothing reserved. */
async function refused(f, s, name, args, rule) {
  const signed = f.signed().length;
  const spends = f.spends().length;
  const d = await s.call(name, args);
  assert.deepEqual([d.sato_agent.ok, d.sato_agent.exit_code, d.refused?.[0]?.rule], [false, 3, rule], shown(d));
  assert.equal(f.signed().length, signed, "the signer was not asked");
  assert.equal(f.spends().length, spends, "nothing was reserved or spent");
  return d;
}

test("pay: a payee or a price that changed after the preview is refused before any signature; the job can be previewed again", async (t) => {
  const f = await ready(t);
  const s = await connect(t);
  const dry = ok(await s.call("pay", PAY), "preview");
  assert.ok(Date.parse(dry.mcp.expires_at) > Date.now(), shown(dry.mcp));
  f.seller({ payTo: B });
  await refused(f, s, "pay", { ...go(dry, PAY), max_price: "0.5" }, "payee_changed");
  f.seller({ amount: "900000" }); // no ceiling anywhere: the previewed price still binds
  await refused(f, s, "pay", go(dry, PAY), "price_changed");

  // The same job, previewed again, then a lower price than shown: a better deal passes.
  ok(await s.call("pay", { ...PAY, job_id: dry.mcp.job_id }), "second preview");
  f.seller({ amount: "100000" });
  ok(await s.call("pay", go(dry, PAY)), "cheaper");
  assert.equal(f.spends().filter((r) => r.job_id === dry.mcp.job_id).length, 1);
  const signed = f.signed().length;
  assert.equal((await s.call("pay", go(dry, PAY))).existing, true);
  assert.equal(f.signed().length, signed);
});

test("pay: a request priced in the preview and free at execute passes, and nothing is signed or spent", async (t) => {
  const f = await ready(t);
  const s = await connect(t);
  const dry = ok(await s.call("pay", PAY), "preview");
  f.seller({ free: true });
  const signed = f.signed().length;
  const spends = f.spends().length;
  const d = ok(await s.call("pay", go(dry, PAY)), "free now");
  assert.equal(d.free, true, shown(d));
  assert.equal(f.signed().length, signed, "nothing was signed");
  assert.equal(f.spends().length, spends, "nothing was spent");
});

test("pay: the preview record keeps the address and a digest, never the query of the URL", async (t) => {
  const f = await ready(t);
  const s = await connect(t);
  const keyed = { ...PAY, url: `${PAY.url}?api_key=not-a-real-key-123` };
  const dry = ok(await s.call("pay", keyed), "preview");
  const folderOfPreviews = join(f.home, "previews");
  const kept = readdirSync(folderOfPreviews).map((n) => readFileSync(join(folderOfPreviews, n), "utf8")).join("\n");
  assert.doesNotMatch(kept, /api_key|not-a-real-key/);
  const terms = JSON.parse(kept).terms.eq;
  assert.equal(terms.url, PAY.url);
  assert.equal(terms.url_digest, createHash("sha256").update(JSON.stringify(keyed.url)).digest("hex"));
  ok(await s.call("pay", go(dry, keyed)), "the same URL executes");

  const { urlTerms } = await import("../src/preview.js");
  const [a, b] = [urlTerms("link", "https://shop.test/pay?key=one"), urlTerms("link", "https://shop.test/pay?key=two")];
  assert.equal(a.link, "https://shop.test/pay");
  assert.equal(b.link, a.link);
  assert.notEqual(b.link_digest, a.link_digest, "another query is still another request");
});

test("pay: a max_price given on the preview applies to the execute that gives none", async (t) => {
  const f = await ready(t);
  const s = await connect(t);
  const post = { ...PAY, method: "POST", data: "{}" }; // no price is asked in the preview of a POST
  const dry = ok(await s.call("pay", { ...post, max_price: "0.3" }), "preview");
  const signed = f.signed().length;
  const d = await s.call("pay", go(dry, post)); // the seller asks 0.50
  assert.equal(d.sato_agent.ok, false, shown(d));
  assert.equal(d.refused[0].rule, "price_over_max", shown(d));
  await s.call("pay", { ...go(dry, post), max_price: "5" }); // a looser ceiling later raises nothing
  assert.equal(f.signed().length, signed);
  assert.equal(f.spends().length, 0);
});

test("send: a restarted server and a second server hold an execute to the preview", async (t) => {
  const f = await ready(t);
  const first = await serverProcess(t);
  const dry = ok(await first.call("send", SEND), "preview");
  await first.close();

  const restarted = await serverProcess(t);
  const other = await connect(t);
  const changed = { ...go(dry, SEND), to: B, amount: "4" };
  await refused(f, restarted, "send", changed, "job_conflict");
  await refused(f, other, "send", changed, "job_conflict");
  ok(await other.call("send", go(dry, SEND)), "the previewed terms");
  assert.equal((await restarted.call("send", go(dry, SEND))).existing, true);
  assert.equal(f.spends().length, 1);
});

test("an expired preview, a removed one and another wallet are refused; a complete instruction still runs in one call", async (t) => {
  const f = await ready(t);
  const s = await connect(t);
  const now = Date.now;
  Date.now = () => now() - 31 * 60_000; // the server's clock when it starts the preview
  let old;
  try {
    old = ok(await s.call("send", SEND), "old preview");
  } finally {
    Date.now = now;
  }
  await refused(f, s, "send", go(old, SEND), "preview_expired");

  const gone = ok(await s.call("send", SEND), "preview to be removed");
  rmSync(join(f.home, "previews"), { recursive: true });
  await refused(f, s, "send", go(gone, SEND), "preview_unknown");

  const mine = ok(await s.call("send", SEND), "preview with the outside wallet");
  await f.owner("wallet", "use", "local", "evm");
  await refused(f, s, "send", go(mine, SEND), "wallet_changed");
  await f.owner("wallet", "use", "external-command", "evm");

  // No preview, the caller's own job id: one call, as before.
  ok(await s.call("send", { ...SEND, dry_run: false, job_id: "own-1" }), "one step");
  assert.equal(f.spends().length, 1);
});

test("the first preview is still held to its terms after 1,001 later previews", async (t) => {
  const f = await ready(t);
  const s = await connect(t);
  const dry = ok(await s.call("send", SEND), "preview");
  const { newPreviewId, readPreview, startPreview } = await import("../src/preview.js");
  for (let i = 0; i < 1001; i += 1) startPreview({ jobId: newPreviewId(), tool: "send", input: "x", terms: true });
  assert.ok(readPreview(dry.mcp.job_id)?.terms, "kept");
  await refused(f, s, "send", { ...go(dry, SEND), amount: "4" }, "job_conflict");
  ok(await s.call("send", go(dry, SEND)), "execute");
});

test("what an execute is held to: payee, ceiling, floor and each item; a better figure passes", async (t) => {
  await ready(t);
  const { PREVIEW_ENV, newPreviewId, holdPreview, startPreview } = await import("../src/preview.js");
  const id = newPreviewId();
  startPreview({ jobId: id, tool: "swap", input: "x", terms: true });
  process.env[PREVIEW_ENV] = id;
  const terms = { eq: { to: A, buy: "ETH" }, max: { amount: "10", units: "900000000000000000000" }, min: { received: "0.5" }, items: { "BTC sell": { max: { size: "1" }, min: { limit_px: "100" } } } };
  holdPreview(terms, { dryRun: true });
  const run = (change) => holdPreview({ ...terms, ...change }, { dryRun: false });
  const rule = (change, expected) => assert.throws(() => run(change), (e) => e.refusals?.[0]?.rule === expected, `${JSON.stringify(change)} -> ${expected}`);
  run({});
  run({ eq: { to: A.toUpperCase().replace("0X", "0x"), buy: "ETH" }, max: { amount: "9.5", units: "1" }, min: { received: "0.6" }, items: {} });
  rule({ eq: { to: B, buy: "ETH" } }, "payee_changed");
  rule({ eq: { to: A, buy: "USDC" } }, "job_conflict");
  rule({ max: { amount: "10.01", units: "1" } }, "price_changed");
  rule({ max: { amount: "10", units: "900000000000000000001" } }, "price_changed");
  rule({ max: { units: "1" } }, "price_changed"); // a figure that is missing is not within a ceiling
  rule({ min: { received: "0.49" } }, "price_bound");
  rule({ items: { "ETH sell": { max: { size: "1" } } } }, "job_conflict");
  rule({ items: { "BTC sell": { max: { size: "1" }, min: { limit_px: "99" } } } }, "price_bound");
  // This preview has no one-time cost among its terms, as one kept by an earlier version: it showed none, so none passes and any stops.
  run({ max: { ...terms.max, one_time_cost_lamports: "0" } });
  rule({ max: { ...terms.max, one_time_cost_lamports: "1" } }, "price_changed");
  // A run that has not compared reserves nothing.
  const { jobRefusals } = await import("../src/jobs.js");
  delete process.env.SATO_AGENT_PREVIEW_HELD;
  assert.equal(jobRefusals([])[0].rule, "preview_unknown");
});

test("one job however practice and the figures are spelled: the CLI (as the Python wrapper calls it) and MCP find it", async (t) => {
  const f = await ready(t);
  await f.owner("practice", "start");
  await f.owner("mcp", "actions", "on", "--practice");
  process.env.SATO_AGENT_HOME = join(f.home, "practice");
  raisesTakeEffect();
  process.env.SATO_AGENT_HOME = f.home;
  delete process.env.SATO_AGENT_EXTERNAL_SIGNER;

  const args = ["--chain", "base", "--to", A, "--amount", "2", "--job-id", "r-1"];
  const first = await f.run(["send", "--json", ...args, "--practice"]);
  assert.equal(first.status, 0, first.all);
  const again = async (argv, env = {}) => {
    const r = await f.run(argv, env);
    const d = JSON.parse(r.stdout);
    assert.deepEqual([r.status, d.existing], [0, true], `${argv.join(" ")}: ${r.all}`);
  };
  await again(["send", "--json", ...args, "--practice"]);
  await again(["send", "--json", ...args], { SATO_AGENT_PRACTICE: "1" });
  await again(["send", "--json", "--chain", "BASE", "--to", A, "--amount", "2.00", "--job-id", "r-1"], { SATO_AGENT_PRACTICE: "1" });

  const transport = new StdioClientTransport({ command: process.execPath, args: [BIN, "mcp", "--practice"], env: { ...process.env }, stderr: "pipe" });
  const client = new Client({ name: "test", version: "0" });
  await client.connect(transport);
  t.after(() => client.close().catch(() => {}));
  const d = await caller(client).call("send", { ...SEND, dry_run: false, job_id: "r-1" });
  assert.equal(d.existing, true, shown(d));

  const other = await f.run(["send", "--json", "--chain", "base", "--to", B, "--amount", "2", "--job-id", "r-1", "--practice"]);
  assert.equal(other.status, 3, other.all);
  assert.match(other.stdout, /job_conflict/);
});

test("a row written by an earlier version (the flags as typed) is still the same job", async () => {
  const { requestDigests } = await import("../src/jobs.js");
  const old = (flags) => createHash("sha256").update(JSON.stringify([["send"], flags.map(([k, v]) => [k, v])])).digest("hex");
  const typed = [["amount", "2"], ["chain", "base"], ["to", A]];
  const withFlag = [typed[0], typed[1], ["practice", true], typed[2]];
  const flags = { chain: "base", to: A, amount: "2" };
  for (const environment of ["real", "practice"]) {
    const { accepts } = requestDigests(["send"], flags, { environment, wallet: null });
    assert.ok(accepts.includes(old(typed)), environment);
    assert.equal(accepts.includes(old(withFlag)), environment === "practice");
  }
  const digest = (f, environment) => requestDigests(["send"], f, { environment, wallet: null }).digest;
  assert.equal(digest(flags, "practice"), digest({ ...flags, practice: true, amount: "2.00", chain: "Base" }, "practice"));
  assert.notEqual(digest(flags, "practice"), digest(flags, "real"));
});

// ------------------------------------------------------------------ a swap whose price moved between preview and execute

const SWAP = { chain: "base", from: "USDC", to: "ETH", amount: "100" };
/** A preview of the swap, then the price moves to `quoteBps` of what it was. */
async function previewedSwap(t, quoteBps) {
  const f = await ready(t);
  market.quoteBps = 10_000;
  market.built.length = 0;
  t.after(() => (market.quoteBps = null));
  const s = await connect(t);
  const dry = ok(await s.call("swap", SWAP), "preview");
  const shownMin = parseUnits(dry.buy.minimum_in_transaction, 18);
  market.quoteBps = quoteBps;
  return { f, s, dry, shownMin };
}
/** The minimum written into the swap transaction that was signed and sent. */
function signedMin() {
  const txs = seen.sent.map((raw) => parseTransaction(raw)).filter((tx) => tx.to.toLowerCase() === ROUTER.toLowerCase());
  return decodeFunctionData({ abi: KYBER_ROUTER_ABI, data: txs.at(-1).data }).args[0].desc.minReturnAmount;
}

test("swap: the price moved down but the preview's minimum can still be delivered: it executes, with that minimum in the transaction", async (t) => {
  const { s, dry, shownMin } = await previewedSwap(t, 9_980);
  const done = ok(await s.call("swap", go(dry, SWAP)), "execute");
  const min = signedMin();
  assert.ok(min >= shownMin, `${min} is under the previewed ${shownMin}`);
  assert.ok(min - shownMin <= shownMin / 9_000n, "within a basis point of the previewed minimum");
  assert.ok(market.built.at(-1).slippage_bps < market.built[0].slippage_bps, "less slippage, never more");
});

test("swap: the price moved below the preview's minimum: nothing is signed, and the job can be previewed again", async (t) => {
  const { f, s, dry } = await previewedSwap(t, 9_850);
  const sent = seen.sent.length;
  await refused(f, s, "swap", go(dry, SWAP), "price_bound");
  assert.equal(seen.sent.length, sent);
  const again = ok(await s.call("swap", SWAP), "a new preview");
  ok(await s.call("swap", go(again, SWAP)), "execute of the new preview");
});

test("swap (chain module stubbed): an execute may cost, once, what the preview showed or less; one that showed no cost allows none", async (t) => {
  const f = await ready(t);
  process.env.NODE_OPTIONS += ` --import=${pathToFileURL(fileURLToPath(new URL("./stubs/register.mjs", import.meta.url))).href}`;
  process.env.SATO_STUB_SWAP = "sale";
  const s = await connect(t);
  const SALE = { chain: "solana", from: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm", to: "USDC", amount: "10" };
  const cost = (lamports) => (lamports === null ? delete process.env.SATO_STUB_COST : (process.env.SATO_STUB_COST = lamports));
  for (const [shownCost, then, passes] of [[null, null, true], [null, "1", false], ["682375", "682375", true], ["682375", "682374", true], ["682375", null, true], ["682375", "682376", false]]) {
    cost(shownCost);
    const dry = ok(await s.call("swap", SALE), "preview");
    cost(then);
    if (passes) ok(await s.call("swap", go(dry, SALE)), `${shownCost} -> ${then}`);
    else await refused(f, s, "swap", go(dry, SALE), "price_changed");
  }
});

test("swap: the price moved up: it executes at the slippage asked for", async (t) => {
  const { s, dry, shownMin } = await previewedSwap(t, 10_020);
  ok(await s.call("swap", go(dry, SWAP)), "execute");
  assert.ok(signedMin() > shownMin);
  assert.equal(market.built.at(-1).slippage_bps, market.built[0].slippage_bps);
});
