// Not a test. The stand-in world for the tests that spend with an outside wallet through the real command: a Base node, a Solana
// node, a signed Sato Hub and a Jupiter, all on 127.0.0.1, and kit folders with the external-command signer chosen.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign as ed25519 } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { address, createKeyPairSignerFromPrivateKeyBytes, getAddressEncoder, getBase64Decoder, getBase64Encoder, getCompiledTransactionMessageDecoder, getCompiledTransactionMessageEncoder, getTransactionDecoder, getTransactionEncoder } from "@solana/kit";
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { decodeFunctionData, encodeFunctionData, keccak256, parseTransaction } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { canonicalJson } from "../src/hub-signature.js";
import { KYBER_ROUTER_ABI } from "../src/swap/kyber-abi.js";
import { freshHome } from "./helpers.js";
import { load, satoResponseFrom, SENDER, transferLog } from "./swap-evm-helpers.js";

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const SIGNER = fileURLToPath(new URL("./stubs/outside-signer.mjs", import.meta.url));
const PRELOAD = fileURLToPath(new URL("./stubs/swap-hub-preload.mjs", import.meta.url));
const hex = (n) => `0x${BigInt(n).toString(16)}`;
const word = (n) => `0x${BigInt(n).toString(16).padStart(64, "0")}`;

export const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const USDC_SOL = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const WSOL = "So11111111111111111111111111111111111111112";
const ETH_FEED = "0x71041dddad3595f9ced3dccfbe3d1f4b0a16bb70";
const SOL_FEED = (await import("../src/chains.js")).chainlinkFeed("base", "SOL").address.toLowerCase();
export const ROUTER = load("usdc-to-eth-build").data.routerAddress;
/** The stand-in's Base swap price: basis points of the recorded quote (null: as recorded), and what it built. */
export const market = { quoteBps: null, built: [] };
export const TO = "0x1111111111111111111111111111111111111111";
export const TO_SOL = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";

export const EVM_KEY = generatePrivateKey();
export const EVM = privateKeyToAccount(EVM_KEY).address;
export const svmSecret = Buffer.from(keccak256(generatePrivateKey()).slice(2), "hex");
export const SVM = (await createKeyPairSignerFromPrivateKeyBytes(svmSecret)).address;

const hubKeys = generateKeyPairSync("ed25519");
const hubX = hubKeys.publicKey.export({ format: "jwk" }).x;
const hubKid = createHash("sha256").update(Buffer.from(hubX, "base64url")).digest("hex").slice(0, 8);

/** A Sato Hub answer signed as Sato Hub signs one, with the throwaway key. */
function signed(body) {
  const signed_at = new Date().toISOString();
  const bare = { ...body, meta: {} };
  const message = Buffer.from(`${signed_at}\n${canonicalJson(bare)}`, "utf8");
  return { ...body, meta: { signature: { alg: "EdDSA", kid: hubKid, signed_at, sig: ed25519(null, message, hubKeys.privateKey).toString("base64url") } } };
}

// deBridge, for a bridge that leaves Base: the contract, its fixed fee, and the real order of test/fixtures/bridge re-addressed to
// whoever asks. The same stand-in node answers for both.
export const DLN = "0xeF4fB24aD0916217251F553c0596F8Edc630EB66";
const DLN_FIX_FEE = 10n ** 12n;
const DLN_TAKE = 4_970_000n; // of the 5 USDC the recorded order gives: a cost under the share that needs the owner's yes
const FIXTURE_OWNER = "d8da6bf26964af9d7eed9e03e53415d37aa96045";
const bridgeFixture = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/bridge/${name}.json`, import.meta.url), "utf8"));
const isDln = (to) => String(to).toLowerCase() === DLN.toLowerCase();

/** A test sets `receipts` to a function of a transaction hash that returns a promise, to hold that receipt back. */
export const held = { receipts: null };

/** What the stand-in nodes and Sato Hub were asked and given. `allowanceOwners`: whose allowance was read. */
export const seen = { sent: [], solSent: [], asked: [], recipients: [], allowanceOwners: [] };
let allowance = 0n;
/** `afterApproval`: run once, before the node answers the next approval it is given (a change made in the middle of a swap). */
export const hooks = { afterApproval: null };
export const setAllowance = (units) => void (allowance = units);
let server;
let base;
let solFixture = null;

// ------------------------------------------------------------------ Base

const approvals = (tx) => String(tx.data ?? "").startsWith("0x095ea7b3");

/** The recorded eth_simulateV1 calls with the recorded taker replaced by `taker`. */
const swapCalls = (taker) => JSON.parse(JSON.stringify(load("usdc-to-eth-sim").result[0].calls).replaceAll(SENDER.slice(2).toLowerCase(), taker.slice(2).toLowerCase()));

function evmRpc(method, params) {
  const block = { number: hex(100), hash: word(1), parentHash: word(0), timestamp: hex(Math.floor(Date.now() / 1000)), baseFeePerGas: hex(1_000_000), gasLimit: hex(30_000_000), gasUsed: "0x0", miner: TO, nonce: "0x0000000000000000", difficulty: "0x0", totalDifficulty: "0x0", extraData: "0x", logsBloom: `0x${"0".repeat(512)}`, mixHash: word(7), sha3Uncles: word(0), stateRoot: word(0), receiptsRoot: word(0), transactionsRoot: word(0), size: "0x1", transactions: [], uncles: [] };
  const price = (usd) => `0x${[1n, BigInt(usd), 1n, BigInt(Math.floor(Date.now() / 1000)), 1n].map((n) => n.toString(16).padStart(64, "0")).join("")}`;
  switch (method) {
    case "eth_chainId":
      return hex(8453);
    case "eth_getCode":
      return [USDC.toLowerCase(), ROUTER.toLowerCase(), DLN.toLowerCase()].includes(params[0].toLowerCase()) ? "0x6080" : "0x";
    case "eth_call": {
      const [p] = params;
      const sel = String(p.data).slice(0, 10);
      const to = String(p.to).toLowerCase();
      if (isDln(to)) return word(DLN_FIX_FEE);
      if (to === ETH_FEED || to === SOL_FEED) {
        if (sel === "0x313ce567") return word(8);
        if (sel === "0xfeaf968c") return price(to === ETH_FEED ? 2500n * 10n ** 8n : 11040n * 10n ** 6n);
      }
      if (sel === "0x313ce567") return word(6);
      if (sel === "0x70a08231") return word(1_000_000_000n);
      if (sel === "0xdd62ed3e") return seen.allowanceOwners.push(`0x${String(p.data).slice(34, 74)}`), word(allowance);
      return word(0);
    }
    case "eth_getBalance":
      return hex(10n ** 17n);
    case "eth_blockNumber":
      return hex(100);
    case "eth_getBlockByNumber":
      return block;
    case "eth_maxPriorityFeePerGas":
      return "0x1";
    case "eth_gasPrice":
      return hex(1_000_000);
    case "eth_estimateGas":
      return hex(60_000);
    case "eth_getTransactionCount":
      return hex(seen.sent.length);
    case "eth_simulateV1": {
      const batch = params[0].blockStateCalls[0].calls;
      const data = (c) => String(c.data ?? c.input);
      if (batch.some((c) => isDln(c.to))) {
        // The bridge's own calls: the order takes what its calldata gives, in USDC, and the fixed fee in ETH.
        const one = (c) => {
          const logs = isDln(c.to)
            ? [transferLog("0xeEeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE", c.from ?? batch[0].from, DLN, DLN_FIX_FEE), transferLog(USDC, c.from ?? batch[0].from, DLN, 5_000_000n)]
            : [];
          return { status: "0x1", returnData: "0x", gasUsed: "0x30000", logs };
        };
        return params[0].blockStateCalls.map((b) => ({ number: hex(100), calls: b.calls.map(one) }));
      }
      if (batch.some((c) => String(c.to).toLowerCase() === ROUTER.toLowerCase())) {
        const calls = swapCalls(batch[0].from);
        return [{ number: hex(100), calls: batch.length === 1 ? [calls[1]] : calls }];
      }
      const at = batch.findIndex((c) => data(c).startsWith("0xa9059cbb"));
      const units = at < 0 ? 0n : BigInt(`0x${data(batch[at]).slice(74, 138)}`);
      const ok = (out) => ({ status: "0x1", returnData: out, gasUsed: "0x5208", logs: [] });
      return [{ calls: batch.map((c, i) => ok(word(i > at && at >= 0 ? (i === at + 1 ? 10n ** 21n - units : units) : i < at && i === at - 1 ? 0n : 10n ** 21n))) }];
    }
    case "eth_sendRawTransaction": {
      const tx = parseTransaction(params[0]);
      seen.sent.push(params[0]);
      if (approvals(tx)) {
        allowance = BigInt(`0x${tx.data.slice(74, 138)}`);
        const hook = hooks.afterApproval;
        hooks.afterApproval = null;
        hook?.();
      }
      else if (String(tx.to).toLowerCase() === ROUTER.toLowerCase() || isDln(tx.to)) allowance = 0n;
      return keccak256(params[0]);
    }
    case "eth_getTransactionReceipt": {
      const raw = seen.sent.find((t) => keccak256(t) === params[0]);
      const tx = raw ? parseTransaction(raw) : {};
      const swap = String(tx.to).toLowerCase() === ROUTER.toLowerCase();
      const logs = swap ? swapCalls(seen.recipients.at(-1))[1].logs.map((l, i) => ({ ...l, blockNumber: hex(100), blockHash: word(1), transactionHash: params[0], transactionIndex: "0x0", logIndex: hex(i), removed: false })) : [];
      return { transactionHash: params[0], status: "0x1", blockNumber: hex(100), blockHash: word(1), transactionIndex: "0x0", from: seen.recipients.at(-1) ?? TO, to: tx.to ?? TO, gasUsed: "0x5208", cumulativeGasUsed: "0x5208", effectiveGasPrice: hex(1_000_000), logs, logsBloom: `0x${"0".repeat(512)}`, type: "0x2", contractAddress: null };
    }
    default:
      return undefined;
  }
}

// ------------------------------------------------------------------ Solana

const recorded = (method, first) => solFixture?.rpc.find((c) => c.method === method && (first === undefined || c.args[0] === first))?.result;
const mintAccount = () => {
  const data = Buffer.alloc(82);
  data[44] = 6;
  data[45] = 1;
  return { data: [data.toString("base64"), "base64"], executable: false, lamports: 1, owner: TOKEN_PROGRAM_ADDRESS, rentEpoch: 0, space: 82 };
};
const usdcAccounts = new Map();

/** The owner's standard USDC account is there, with 50 USDC. */
export async function fundSolana(owner) {
  usdcAccounts.set(owner, (await findAssociatedTokenPda({ owner: address(owner), mint: address(USDC_SOL), tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0]);
}

function solRpc(method, params = []) {
  const ctx = { slot: 1 };
  switch (method) {
    case "getGenesisHash":
      return "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
    case "getBalance":
      return { context: ctx, value: 5_000_000_000 };
    case "getAccountInfo":
      return recorded(method, params[0]) ?? { context: ctx, value: params[0] === USDC_SOL ? mintAccount() : null };
    case "getMultipleAccounts":
      return recorded(method) ?? { context: ctx, value: params[0].map(() => null) };
    case "getTokenAccountsByOwner": {
      const pubkey = usdcAccounts.get(params[0]) ?? WSOL;
      return { context: ctx, value: [{ pubkey, account: { data: { parsed: { info: { tokenAmount: { amount: "50000000", decimals: 6 } } } }, executable: false, lamports: 1, owner: TOKEN_PROGRAM_ADDRESS, rentEpoch: 0, space: 165 } }] };
    }
    case "getMinimumBalanceForRentExemption":
      return params[0] === 0 ? 890_880 : 2_039_280;
    case "getLatestBlockhash":
      return { context: ctx, value: { blockhash: "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM", lastValidBlockHeight: 1000 } };
    case "getBlockHeight":
      return 100;
    case "isBlockhashValid":
      return { context: ctx, value: true };
    case "simulateTransaction":
      return recorded(method) ?? { context: ctx, value: { err: null, logs: [] } };
    case "sendTransaction":
      seen.solSent.push(params[0]);
      return "5".repeat(88);
    case "getSignatureStatuses":
      return { context: ctx, value: [{ slot: 1, confirmations: null, err: null, confirmationStatus: "confirmed" }] };
    case "getTransaction": {
      const sim = recorded("simulateTransaction")?.value;
      if (!sim) return null;
      const keys = compiledOf(seen.solSent.at(-1)).staticAccounts;
      return { slot: 1, transaction: { message: { accountKeys: keys } }, meta: { err: null, fee: sim.fee, preBalances: sim.preBalances, postBalances: sim.postBalances, preTokenBalances: sim.preTokenBalances, postTokenBalances: sim.postTokenBalances, loadedAddresses: sim.loadedAddresses } };
    }
    default:
      return undefined;
  }
}

export const txOf = (tx64) => getTransactionDecoder().decode(getBase64Encoder().encode(tx64));
export const compiledOf = (tx64) => getCompiledTransactionMessageDecoder().decode(txOf(tx64).messageBytes);
export const signedBy = (tx64) => Object.entries(txOf(tx64).signatures).filter(([, s]) => s?.some((b) => b !== 0)).map(([a]) => a);

/** The recorded Jupiter swap of test/fixtures/swap-solana, re-addressed to the outside wallet (as test/swap-solana.test.js does). */
export async function useSolanaSwap(name = "usdc-to-sol") {
  const fx = JSON.parse(fs.readFileSync(new URL(`./fixtures/swap-solana/${name}.json`, import.meta.url), "utf8"));
  const ata = async (owner, mint) => (await findAssociatedTokenPda({ owner: address(owner), mint: address(mint), tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0];
  const map = new Map([[fx.wallet, SVM], [await ata(fx.wallet, USDC_SOL), await ata(SVM, USDC_SOL)], [await ata(fx.wallet, WSOL), await ata(SVM, WSOL)]]);
  const next = JSON.parse([...map].reduce((t, [a, b]) => t.split(a).join(b), JSON.stringify(fx)));
  const enc = getAddressEncoder();
  for (const entry of next.rpc.find((c) => c.method === "simulateTransaction").result.value.accounts) {
    const raw = Buffer.from(entry.data[0], "base64");
    if (entry.owner !== TOKEN_PROGRAM_ADDRESS || raw.length !== 165) continue;
    if (Buffer.compare(raw.subarray(32, 64), Buffer.from(enc.encode(address(fx.wallet)))) === 0) {
      Buffer.from(enc.encode(address(SVM))).copy(raw, 32);
      entry.data[0] = raw.toString("base64");
    }
  }
  const swap = next.http.find((h) => h.url === "/swap");
  const body = JSON.parse(swap.text);
  const tx = txOf(body.swapTransaction);
  const compiled = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  compiled.staticAccounts = compiled.staticAccounts.map((a) => map.get(a) ?? a);
  const messageBytes = getCompiledTransactionMessageEncoder().encode(compiled);
  const signatures = Object.fromEntries(compiled.staticAccounts.slice(0, compiled.header.numSignerAccounts).map((a) => [a, null]));
  body.swapTransaction = getBase64Decoder().decode(getTransactionEncoder().encode({ messageBytes, signatures }));
  swap.text = JSON.stringify(body);
  solFixture = next;
  return { ownAccounts: [await ata(SVM, USDC_SOL), await ata(SVM, WSOL)], recordedAccounts: [await ata(fx.wallet, USDC_SOL), await ata(fx.wallet, WSOL)], recordedWallet: fx.wallet };
}

// ------------------------------------------------------------------ Sato Hub

function bridgeAnswer(args) {
  const fx = bridgeFixture("base-usdc-to-arbitrum-usdc");
  const abi = bridgeFixture("dln-create-salted-order-abi");
  const own = String(args.taker).slice(2).toLowerCase();
  const call = decodeFunctionData({ abi, data: fx.tx.data.replaceAll(FIXTURE_OWNER, own) });
  const [order, ...rest] = call.args;
  const data = encodeFunctionData({ abi, functionName: call.functionName, args: [{ ...order, takeAmount: DLN_TAKE }, ...rest] });
  return signed({
    mode: "build-tx",
    venue: "debridge",
    chain: args.chain_in,
    chain_out: args.chain_out,
    recipient: args.recipient,
    token_in: args.token_in,
    token_out: args.token_out,
    amount_in: args.amount_in,
    amount_out: DLN_TAKE.toString(),
    sato_fee_bps: 25,
    sato_fee_recipient: "0xcEE53Eb001d4d1743EF9df333Dcf45bC38622bE9",
    sato_fee_tier: "cross_chain",
    tx: { to: fx.tx.to, data, value: DLN_FIX_FEE.toString(), approval_target: fx.tx.to, chain_id: 8453 },
    bridge: { protocol: "debridge-dln", order_id: fx.orderId, fix_fee_wei: DLN_FIX_FEE.toString(), take_amount: DLN_TAKE.toString(), allowed_taker_dst: order.allowedTakerDst },
  });
}

function swapAnswer(args) {
  seen.asked.push(args);
  if (args.venue === "debridge") return bridgeAnswer(args);
  seen.recipients.push(args.taker);
  if (args.chain_in === "Solana") {
    return signed({ mode: "recommend", venue: "jupiter-aggregator", chain: "Solana", token_in: args.token_in, token_out: args.token_out, amount_in: args.amount_in, sato_fee_bps: 15, sato_fee_tier: "major", gate: { verdict: "caution", refusals: [], policy_id: null, policy_version: null } });
  }
  const route = load("usdc-to-eth-route");
  const build = load("usdc-to-eth-build");
  const call = decodeFunctionData({ abi: KYBER_ROUTER_ABI, data: build.data.data });
  const execution = JSON.parse(JSON.stringify(call.args[0], (_k, v) => (typeof v === "bigint" ? `n:${v}` : v)), (_k, v) => (typeof v === "string" && v.startsWith("n:") ? BigInt(v.slice(2)) : v));
  execution.desc.dstReceiver = args.taker;
  // A test moves the price: the quote in basis points of the recorded one, built at the slippage asked for.
  if (market.quoteBps !== null) {
    const out = (BigInt(route.data.routeSummary.amountOut) * BigInt(market.quoteBps)) / 10_000n;
    route.data.routeSummary.amountOut = String(out);
    execution.desc.minReturnAmount = (out * BigInt(10_000 - args.slippage_bps)) / 10_000n;
    market.built.push({ slippage_bps: args.slippage_bps, min: execution.desc.minReturnAmount });
  }
  build.data.data = encodeFunctionData({ abi: KYBER_ROUTER_ABI, functionName: call.functionName, args: [execution] });
  return signed(satoResponseFrom(route, build));
}

/** Sato Hub's signed plan for a perp order that opens (test/stubs/perps-hub-preload.mjs): BTC as test/stubs/only-local.mjs lists it. */
function perpPlan(q) {
  const builder = "0xcEE53Eb001d4d1743EF9df333Dcf45bC38622bE9";
  const leverage = Number(q.leverage);
  const b = { address: builder, address_in_action: builder.toLowerCase(), fee_bps: 5, fee_tenths_bps: 50, max_fee_rate: "0.05%", venue_cap_bps: 10, sentence: "fee" };
  return signed({
    schema: "sato.perp.plan.v1",
    kind: "perp-plan",
    mode: "build",
    venue: "hyperliquid",
    network: "testnet",
    dex: "main",
    source: "venue-observed",
    route_id: "rt_perp_test_1",
    market: { coin: "BTC", asset_index: 0, sz_decimals: 5, max_leverage: 40, margin_mode: null },
    mid: 48200.5,
    order: { side: q.side, reduce_only: false, size: q.size, est_notional_usd: 1, limit_px: "48683", tif: "Ioc", slippage_bps: Number(q.slippage_bps), slippage_bps_source: "requested" },
    leverage: { requested: leverage, applied: true, max: 40, margin_mode: "isolated", margin_mode_source: "requested" },
    builder: b,
    approval: { approved: true },
    unsigned_actions: [
      { purpose: "set_leverage", action: { type: "updateLeverage", asset: 0, isCross: false, leverage } },
      { purpose: "order", action: { type: "order", orders: [{ a: 0, b: q.side === "buy", p: "48683", s: q.size, r: false, t: { limit: { tif: "Ioc" } } }], grouping: "na", builder: { b: builder.toLowerCase(), f: 50 } } },
    ],
    withheld: null,
    risk: "A perpetual position can be liquidated.",
  });
}

// ------------------------------------------------------------------ the server

before(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const reply = (body) => (res.writeHead(200, { "content-type": "application/json" }), res.end(typeof body === "string" ? body : JSON.stringify(body)));
      if (req.url.startsWith("/jup/")) {
        const path = req.url.slice("/jup".length);
        return reply(solFixture.http.find((h) => (path.startsWith("/quote") ? h.url.startsWith("/quote") : h.url === path)).text);
      }
      if (req.url.startsWith("/api/route/perp")) return reply(perpPlan(Object.fromEntries(new URL(req.url, "http://x").searchParams)));
      if (req.url === "/api/route/receipt") return void res.writeHead(204).end();
      const body = JSON.parse(raw);
      if (req.url === "/api/mcp") {
        if (body.method !== "tools/call") return reply({ jsonrpc: "2.0", id: body.id ?? null, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "stand-in", version: "0" } } });
        const out = body.params.name === "onchain_agent_swap" ? swapAnswer(body.params.arguments) : null;
        return reply({ jsonrpc: "2.0", id: body.id, result: out ? { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out } : { isError: true, content: [{ type: "text", text: "not served here" }] } });
      }
      const rpc = req.url === "/sol" ? solRpc : evmRpc;
      const one = (j) => {
        const result = rpc(j.method, j.params);
        return result === undefined ? { jsonrpc: "2.0", id: j.id, error: { code: -32601, message: `method ${j.method} not found` } } : { jsonrpc: "2.0", id: j.id, result };
      };
      const answer = () => reply(Array.isArray(body) ? body.map(one) : one(body));
      const wait = held.receipts && [body].flat().find((j) => j.method === "eth_getTransactionReceipt");
      const hold = wait ? held.receipts(wait.params[0]) : null;
      if (hold) return void hold.then(answer);
      answer();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.closeAllConnections?.() ?? server?.close());

// ------------------------------------------------------------------ a kit folder

const PASSED = ["TEST_OUTSIDE_EVM_KEY", "TEST_OUTSIDE_SVM_KEY", "TEST_SIGNER_LOG", "TEST_SIGNER_IDS", "TEST_SIGNER_MODE", "TEST_SIGNER_LOOKUP", "TEST_SIGNER_KILL_AT"];

/** One folder with its own wallet and limits, the outside wallet configured and chosen, and helpers to run commands in it. */
export async function folder({ choose = ["evm", "solana"], ops = ["signTx"], chains = "base,solana", limits = ["--per-tx", "200", "--per-day", "1000"], always = {} } = {}) {
  allowance = 0n;
  const home = freshHome();
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const config = join(home, "outside-signer.json");
  const signerLog = join(home, "outside-signer.log");
  const idLog = join(home, "outside-signer.ids");
  const entry = (a) => ({ command: [process.execPath, SIGNER], address: a, ops, approval: "per-tx", env: PASSED });
  fs.writeFileSync(config, JSON.stringify({ evm: entry(EVM), svm: entry(SVM) }), { mode: 0o600 });
  fs.writeFileSync(signerLog, "");
  fs.writeFileSync(idLog, "");
  const env = () => ({
    ...process.env,
    SATO_AGENT_HOME: home,
    SATO_AGENT_BASE_RPC: `${base}/evm`,
    SATO_AGENT_SOLANA_RPC: `${base}/sol`,
    SATO_AGENT_MCP_URL: `${base}/api/mcp`,
    SATO_TEST_HUB: JSON.stringify({ base, jwks: { keys: [{ kty: "OKP", crv: "Ed25519", kid: hubKid, x: hubX }] } }),
    SATO_AGENT_EXTERNAL_SIGNER: config,
    TEST_OUTSIDE_EVM_KEY: EVM_KEY,
    TEST_OUTSIDE_SVM_KEY: svmSecret.toString("base64"),
    TEST_SIGNER_LOG: signerLog,
    TEST_SIGNER_IDS: idLog,
    ...always,
  });
  const run = (args, more = {}) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, ["--import", PRELOAD, BIN, ...args], { env: { ...env(), ...more } });
      let stdout = "";
      let stderr = "";
      p.stdout.on("data", (d) => (stdout += d));
      p.stderr.on("data", (d) => (stderr += d));
      p.on("close", (status, signal) => resolve({ status, signal, stdout, stderr, all: stdout + stderr }));
    });
  const json = async (...args) => JSON.parse((await run([...args, "--json"])).stdout);
  /** An owner's command: the approval it asks for is given. */
  const owner = async (...args) => {
    let r = await run(args);
    if (r.status === 5) r = await run([...args, "--approve", /--approve ([0-9a-f]{8})/.exec(r.all)[1]]);
    assert.equal(r.status, 0, r.all);
    return r;
  };
  /** `owner`, without yielding: for `hooks.afterApproval`. */
  const ownerSync = (...args) => {
    const once = (extra) => spawnSync(process.execPath, ["--import", PRELOAD, BIN, ...args, ...extra], { env: env(), encoding: "utf8", timeout: 60_000 });
    let r = once([]);
    if (r.status === 5) r = once(["--approve", /--approve ([0-9a-f]{8})/.exec(r.stdout + r.stderr)[1]]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  };
  const mine = await json("init");
  assert.ok(mine.solana, JSON.stringify(mine));
  await fundSolana(mine.solana);
  await fundSolana(SVM);
  await owner("policy", "set", "--chains", chains, "--approval", "auto", ...limits);
  for (const family of choose) await owner("wallet", "use", "external-command", family);
  const lines = (file) => fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  const ledger = () => lines(join(home, "ledger.jsonl")).map(JSON.parse);
  /** Each job's ledger lines merged, for the kinds that move value. */
  const spends = () => {
    const by = new Map();
    for (const r of ledger()) if (r.id) by.set(r.id, { ...by.get(r.id), ...r, kind: by.get(r.id)?.kind ?? r.kind });
    return [...by.values()].filter((r) => ["send", "swap", "x402", "bridge", "order", "checkout"].includes(r.kind));
  };
  /** Both keys of the folder's own wallet file replaced with text no signing primitive takes (the addresses are kept). */
  const breakOwnKeys = () => {
    const file = join(home, "wallet.json");
    const w = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.ok(w.evm.private_key && w.solana.secret_key_b64, "the file store holds the keys");
    w.evm.private_key = "not-a-key";
    w.solana.secret_key_b64 = "bm90IGEga2V5";
    fs.writeFileSync(file, JSON.stringify(w, null, 2) + "\n");
  };
  return { home, config, env, mine, run, json, owner, ownerSync, ledger, spends, breakOwnKeys, signed: () => lines(signerLog), ids: () => lines(idLog) };
}
