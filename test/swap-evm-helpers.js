// Shared by the swap tests (not itself a test file).
//
// The Sato Hub response is BUILT here from a real KyberSwap route + build
// (test/fixtures/swap-evm/*.json, recorded by record.mjs), wrapped in the shape
// SWAP-CONTRACT section 1 gives. Its signature is a stand-in: the tests inject
// a verifier. Sato Hub itself is never called (build-tx writes a public record).

import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { keccak256, parseTransaction } from "viem";
import { purposeRefusal } from "../src/signers/purposes.js";
import { assertNotStopped } from "../src/stop.js";
import { filled, realSign } from "./evm-fake-sign.js";

export const FIXTURES = fileURLToPath(new URL("./fixtures/swap-evm/", import.meta.url));
export const SENDER = "0x20FE51A9229EEf2cF8Ad9E89d91CAb9312cF3b7A"; // public, funded; the taker in the recorded fixtures

export const load = (name) => JSON.parse(fs.readFileSync(`${FIXTURES}${name}.json`, "utf8"));
const clone = (o) => JSON.parse(JSON.stringify(o));

/**
 * Sato Hub's real `price_impact` block for a KyberSwap route (app lib/route/adapters/kyberswap.ts): Kyber reports no
 * price impact (reported_bps null); the USD gap is (in - out) / in in basis points, to 2 places, from the route's own
 * amountInUsd / amountOutUsd. Top level of the answer, not inside a route summary.
 */
export function realPriceImpact(route) {
  const num = (v) => (v === undefined || v === null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
  const inUsd = num(route.amountInUsd);
  const outUsd = num(route.amountOutUsd);
  return {
    reported_bps: null,
    usd_value_gap_bps: inUsd === null || outUsd === null || inUsd <= 0 ? null : Math.round(((inUsd - outUsd) / inUsd) * 10_000 * 100) / 100,
    amount_in_usd: inUsd,
    amount_out_usd: outUsd,
    source: "KyberSwap routes API, routeSummary.amountInUsd and amountOutUsd (the venue's own USD valuations; it reports no price-impact field).",
  };
}

/** A Sato-shaped build-tx response for one recorded case ("usdc-to-eth" | "eth-to-usdc" | "usdc-to-weth"). */
export function satoResponse(name, opts = {}) {
  return satoResponseFrom(load(`${name}-route`), load(`${name}-build`), opts);
}

/**
 * The same shape from a KyberSwap `routes` body and a `route/build` body (recorded, or fetched live by the fork test).
 * `feeSide`: "in" | "out" sets `sato_fee_side` (as the updated Sato Hub app does); left undefined the field is absent (an
 * answer from before the app disclosed it). `market`: carry the route summary's USD figures and priceImpact, if it has them.
 */
export function satoResponseFrom(routeBody, buildBody, { signedAt = new Date().toISOString(), tokenIn, tokenOut, feeSide, market = false, hubName = "Base", chainId = 8453, feeBps = 15, feeTier } = {}) {
  const route = routeBody.data.routeSummary;
  const build = buildBody.data;
  const by = route.extraFee?.chargeFeeBy ?? "currency_in";
  return {
    ...(feeSide !== undefined ? { sato_fee_side: feeSide } : {}),
    ...(market ? { price_impact: realPriceImpact(route) } : {}),
    mode: "build-tx",
    route_id: "rt_fixture00001",
    venue: "kyberswap",
    chain: hubName,
    token_in: tokenIn ?? route.tokenIn,
    token_out: tokenOut ?? route.tokenOut,
    amount_in: route.amountIn,
    amount_out: route.amountOut,
    sato_fee_bps: feeBps,
    // v0.5.3: the tier is part of the disclosure. Left undefined it follows the published rate of the bps (3 stable, 15 major,
    // 75 token); pass `feeTier: null` to leave the field out (an answer that does not disclose its tier).
    ...(feeTier === null ? {} : (feeTier ?? { 3: "stable", 15: "major", 75: "token" }[feeBps]) ? { sato_fee_tier: feeTier ?? { 3: "stable", 15: "major", 75: "token" }[feeBps] } : {}),
    sato_fee_recipient: "0xcEE53Eb001d4d1743EF9df333Dcf45bC38622bE9",
    disclosure: `On KyberSwap the fee is the feeAmount/feeReceiver parameter on the route itself (chargeFeeBy=${by}, in bps), taken by the KyberSwap router on the ${by === "currency_out" ? "output" : "input"} token; the quoted amountOut already reflects it.`,
    chosen_by: [],
    alternatives: [],
    preflight: null,
    unavailable_venues: [],
    gate: { verdict: "caution", refusals: [], policy_id: null, policy_version: null },
    gate_result: null,
    simulation: { ok: true, lane: "evm_rpc+override", gas: build.gas, expectedOut: null, revert: null, reason: null, preconditions: [], precondition_only: false, overrides: [], checked_at: signedAt, digest: "fixture" },
    preconditions: [],
    tx: {
      to: build.routerAddress,
      approval_target: build.routerAddress,
      data: build.data,
      value: build.transactionValue,
      gas: build.gas,
      chain_id: chainId,
      transaction_base64: null,
    },
    withheld: null,
    checked_at: signedAt,
    caveat: "fixture",
    lane: "same-chain",
    receipt_url: "https://satohub.ai/swap/receipts/rt_fixture00001",
    non_custodial: "Sato Hub holds no keys, signs nothing and broadcasts nothing.",
    meta: { signature: { alg: "EdDSA", kid: "b04bd38b", sig: "fixture-not-a-real-signature", signed_at: signedAt, jwks_url: "https://satohub.ai/.well-known/jwks.json", canonicalization: "fixture" } },
  };
}

export const recordedSimulation = (name) => clone(load(`${name}-sim`));
export const passes = async () => ({ ok: true });

/** A simulate() that replays a recorded eth_simulateV1 result and remembers what it was asked. */
export function replay(sim, seen = []) {
  return async (req) => {
    seen.push(req);
    return clone(sim.result);
  };
}

// ----------------------------------------------------------------- a fake chain, for the execute tests

const APPROVE = "0x095ea7b3";
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
export const topicAddr = (a) => `0x${a.toLowerCase().replace(/^0x/, "").padStart(64, "0")}`;
export const transferLog = (token, from, to, value) => ({
  address: token,
  topics: [TRANSFER, topicAddr(from), topicAddr(to)],
  data: `0x${BigInt(value).toString(16).padStart(64, "0")}`,
});

/**
 * Just enough of a viem client for signAndSend and executeBaseSwap. `script.receipts`
 * says what each broadcast does, in order: "success", "revert", "reject" (the node
 * refuses it), "nonce" (no receipt ever: Pending), or a { status, logs } object.
 * `state.allowance` is read by allowance(), set by a successful approve.
 */
/**
 * `stale`: behaves like a load-balanced public RPC right after a block: reads still return the
 * allowance from before our approval, and a gas estimate it has to make for the swap reverts with
 * TRANSFER_FROM_FAILED (seen live on Base, 2026-10-09). Only a request that brings its own nonce
 * and gas avoids the estimate.
 *
 * Every transaction is in block 100. `finalized` is the last final block (99n: none of them is final yet). `others`: transactions of
 * this wallet from before, { [hash]: nonce }, all in block 100 too. `landed`: a refused transaction is in a block all the same.
 * A broadcast at a nonce one of these has is refused ("nonce too low") and takes no step of the script.
 */
export function fakeChain({ address, allowance = 0n, receipts = [], balance = 0n, balanceAfter = 0n, stale = false, chainKey, estimate = 150_000n, finalized = 1000n, others = {}, landed = false, real = false } = {}) {
  const state = { allowance, sent: [], hashes: [], staleAllowance: allowance, estimated: [] };
  let n = 0;
  const inBlock = (step) => step !== "nonce" && step !== "used" && (step !== "reject" || landed);
  const chainNo = ++chains;
  const account = { address };
  // `real`: the address is the test folder's own wallet, which really signs. Otherwise stand-in bytes.
  const own = () => real;
  const wallet = {
    async prepareTransactionRequest(req) {
      if (stale && !req.data?.startsWith(APPROVE) && req.gas === undefined) {
        throw Object.assign(new Error("Execution reverted with reason: TransferHelper: TRANSFER_FROM_FAILED."), { shortMessage: "Execution reverted with reason: TransferHelper: TRANSFER_FROM_FAILED." });
      }
      state.sent.push({ to: req.to, data: req.data, value: req.value, nonce: req.nonce, gas: req.gas });
      return { ...req, ...(own() ? filled(req, chainNo) : {}), nonce: req.nonce ?? state.sent.length };
    },
    async signTransaction(prepared) {
      if (own()) return realSign(prepared);
      // client + nonce + calldata: two different transactions never share a hash, even on the same nonce
      return `0x${String(chainNo).padStart(8, "0")}${String(prepared.nonce).padStart(8, "0")}${keccak256(prepared.data ?? "0x").slice(2)}`;
    },
  };
  const pub = {
    async sendRawTransaction({ serializedTransaction }) {
      // As a real node: a nonce that a transaction in a block has is used up, whatever the script says about the next broadcast.
      const nonce = own() ? parseTransaction(serializedTransaction).nonce : Number(serializedTransaction.slice(10, 18));
      const used = Object.values(others).includes(nonce) || state.hashes.some((h) => h.nonce === nonce && inBlock(h.step));
      const step = used ? "used" : (receipts[n++] ?? "success");
      state.hashes.push({ hash: keccak256(serializedTransaction), nonce, step, tx: state.sent[state.hashes.length] });
      if (used) throw Object.assign(new Error("nonce too low"), { shortMessage: "nonce too low", details: `nonce too low: tx nonce ${nonce}` });
      if (step === "reject") throw Object.assign(new Error("insufficient funds for gas"), { shortMessage: "insufficient funds", details: "insufficient funds for gas * price + value" });
    },
    async waitForTransactionReceipt({ hash }) {
      const h = state.hashes.find((x) => x.hash === hash);
      if (h.step === "nonce") throw new Error("timed out");
      const spec = typeof h.step === "string" ? { status: h.step } : h.step;
      const status = spec.status === "revert" ? "reverted" : "success";
      if (status === "success" && h.tx.data?.startsWith(APPROVE)) state.allowance = BigInt(`0x${h.tx.data.slice(-64)}`);
      if (status === "success" && spec.spends !== undefined) state.allowance -= spec.spends;
      return { transactionHash: hash, from: address, status, logs: spec.logs ?? [], blockNumber: 100n, blockHash: blockHash(100n), gasUsed: 100_000n, effectiveGasPrice: 1_000_000n, l1Fee: 0n };
    },
    // What proof is read from (src/reconcile.js).
    async getTransactionReceipt({ hash }) {
      const h = state.hashes.find((x) => x.hash === hash);
      if (!(hash in others) && (!h || !inBlock(h.step))) throw Object.assign(new Error("could not be found"), { name: "TransactionReceiptNotFoundError" });
      const status = (h?.step.status ?? h?.step) === "revert" ? "reverted" : "success";
      return { transactionHash: hash, from: address, status, logs: h?.step.logs ?? [], blockNumber: 100n, blockHash: blockHash(100n) };
    },
    async getTransaction({ hash }) {
      if (!(hash in others)) throw new Error("not found");
      return { hash, from: address, nonce: others[hash] };
    },
    async getBlock({ blockTag, blockNumber }) {
      const number = blockTag ? finalized : blockNumber;
      return { number, hash: blockHash(number), timestamp: 1_700_000_000n };
    },
    async getChainId() {
      return { bnb: 56, arbitrum: 42161, polygon: 137, ethereum: 1, optimism: 10 }[chainKey] ?? 8453;
    },
    async readContract({ functionName } = {}) {
      if (functionName === "balanceOf") return 10n ** 30n; // a wallet with enough of any token
      return stale ? state.staleAllowance : state.allowance;
    },
    async getBalance({ blockNumber }) {
      return blockNumber === 100n ? balanceAfter : balance;
    },
    /** What the node says the gas of a transaction is (a number, or a function that may throw); remembered in state.estimated. */
    async estimateGas(args) {
      state.estimated.push(args);
      const out = typeof estimate === "function" ? await estimate(args, state.estimated.length) : estimate;
      return out;
    },
  };
  // `chainKey`: the chain this client is for, as a real client (src/base.js `clients`) carries it. None means Base's, like a v0.3 client.
  const c = { account, wallet, pub, sleep: async () => {}, ...(chainKey ? { chainKey } : {}) };
  if (!real) STAND_INS.set(c, standInSigner(c));
  return { c, state };
}
const STAND_INS = new WeakMap();

/**
 * Makes a fake client fill in the gas as a real one does: a request with no `gas` gets the node's estimate (a number, or a function that
 * may throw, as for a transaction that would revert). Returns the list of what is signed, { data, gas }: the limit on the transaction
 * itself, not the one that was asked for.
 */
export function signedLimits(c, estimate) {
  const signed = [];
  const { prepareTransactionRequest: prepare, signTransaction: sign } = c.wallet;
  c.wallet.prepareTransactionRequest = async (req) => {
    const gas = req.gas ?? (typeof estimate === "function" ? estimate(req) : estimate);
    return { ...(await prepare(req)), gas };
  };
  c.wallet.signTransaction = async (prepared) => {
    signed.push({ data: prepared.data, gas: prepared.gas });
    return sign(prepared);
  };
  return signed;
}

/**
 * A signer for a fake client whose address is a recorded public one, with no key: the request is held to its declared purpose
 * (src/signers/purposes.js) and the owner's stop as the kit's own adapter holds it, then the fake wallet's stand-in bytes are returned.
 */
export function standInSigner(c) {
  return {
    id: "stand-in",
    signTx: async (request, ctx) => {
      const wrong = await purposeRefusal({ family: "evm", kind: "tx", request, address: c.account.address, ctx });
      if (wrong) return { status: "refused", by: "adapter", reason: wrong };
      try {
        assertNotStopped();
      } catch (cause) {
        return { status: "refused", by: "policy", reason: "stopped", cause };
      }
      return { status: "signed", payload: await c.wallet.signTransaction(request) };
    },
  };
}
/** The deps of an execute call, with the stand-in signer of its fake client (none for a `real: true` one, which signs with the folder's key). */
export const withSigner = (deps) => (STAND_INS.has(deps.c) ? { signer: STAND_INS.get(deps.c), ...deps } : deps);
let chains = 0;
const blockHash = (n) => `0x${n.toString(16).padStart(64, "0")}`;

/**
 * Seal this (temporary) home with the public address of a recorded fixture instead of a key of its own: proof is only read for the
 * folder's own wallet. No key exists, so nothing can sign. Call it after freshHome().
 */
export async function sealAs(evm, solana = "vines1vzrYbzLMRdu58ou5XTby4qAqVRLmqo36NKPTg") {
  const { paths, writePrivate } = await import("../src/store.js");
  const { SEALED_WALLET_VERSION, commitWallet } = await import("../src/integrity.js");
  writePrivate(paths.wallet(), JSON.stringify({ version: SEALED_WALLET_VERSION, evm: { address: evm }, solana: { address: solana } }));
  commitWallet({ evm, solana }, { id: "wallet", ts: new Date().toISOString(), kind: "wallet", status: "created", evm, solana });
}
