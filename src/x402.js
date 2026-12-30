// Pay for an HTTP resource with x402, in USDC, from the agent's wallet: on Base
// or on Solana, whichever chain the owner's policy allows (see resolvePayChain).
//
// The limits apply twice: as an x402 payment policy (only an option inside the
// limits can be chosen), and again right before signing, where the spend is
// reserved under the spend lock.
//
// A SIGNED payment always stays counted. An x402 payment is a signed message
// that the server can settle until it expires, even if it answers 402 again or
// errors. So the agent also refuses authorizations that would stay valid for
// more than MAX_AUTH_WINDOW_S.
//
// On Base the signed message is an EIP-3009 authorization. Only that transfer
// method is accepted (a permit2 offer has no expiry the agent can bound). After
// signing, its amount, recipient, payer and expiry are compared with what was
// reserved; anything else is not sent, STAYS counted, and the command exits 4.
//
// On Solana the signed message is a transaction. Its fee payer is the server's
// facilitator and its lifetime is its recent blockhash (about a minute). After
// signing, the agent decodes that transaction and sends it only if it is exactly
// one USDC transfer of the reserved amount to the recipient (see x402-solana.js).
// If it is not, nothing is sent, the spend STAYS counted, and the command exits 4.
//
// ONE RUN, ONE SIGNATURE; ONE REQUEST, ONE PAYMENT. `pay` signs at most once in
// a run, and refuses a request whose earlier payment is open, or settled and not
// delivered (src/x402-unfinished.js). To get an answer that was lost, `collect`
// sends the SAME signed payment again. That cannot move money twice, and what
// follows was read in the installed @x402 packages (2.29.0):
//   exact on an EVM chain, protocol v1 and v2: the payload is an EIP-3009
//     authorization with a random 32-byte nonce (@x402/evm createNonce), and the
//     token contract takes a nonce once per payer. A facilitator that gets it
//     again answers `invalid_exact_evm_nonce_already_used`; past validBefore
//     nobody can use it.
//   exact on Solana, protocol v1 and v2: the payload is one transaction on a
//     recent blockhash. The network takes the same transaction once, and none
//     after that blockhash has expired. A facilitator keeps the messages it is
//     settling and answers `duplicate_settlement`. Its own signature is added
//     to the same message, so it is still that one transaction.
//   Nothing else is signed by this kit: permit2 offers, other schemes
//     (`upto`, `batch-settlement`) and durable-nonce transactions are refused, so
//     nothing is claimed about sending those again.
// The library itself asks twice at most: once without a payment and once with
// it. It makes a second payment only when a hook reports `recovered`, and only its
// batch-settlement schemes have such a hook. `pay` refuses a second one anyway.
//
// Everything a server sends (amounts, addresses, receipts, error text) is
// checked or cleaned (src/text.js) before it is printed or written to the ledger.

import { wrapFetchWithPayment, x402Client, x402HTTPClient, decodePaymentResponseHeader } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm";
import { EVM_NETWORK_CHAIN_ID_MAP, ExactEvmSchemeV1 } from "@x402/evm/v1";
import { isAddress } from "viem";
import { evaluate, loadPolicy } from "./policy.js";
import { read, record, release, reserve, spentLast24h, spentUsdIn } from "./ledger.js";
import { requestIdFor } from "./jobs.js";
import { withLedgerLock } from "./integrity.js";
import { kindRefusal } from "./modules.js";
import { Pending, Refused } from "./errors.js";
import { SignerAwaiting, SignerUnknown, evmAccountAdapter, holdOpen, typedDataSigner } from "./signers/sign.js";
import { USDC_DECIMALS, unitsToUsd, usdToUnits } from "./amount.js";
import { DEFAULT_EVM_CHAIN, chainsWith, evmChain, evmChainKeys, explorerAddress, explorerTx, getChain, isEvm, isKnownChain, labelList, labelOf, stableByAddress } from "./chains.js";
import { assertNotStopped, assertNotStoppedBeforeSending } from "./stop.js";
import { clean, cleanOrNull } from "./text.js";
import { userAgent } from "./version.js";
import { IN_FLIGHT_MS, collectRefusal, digestsOf, dropKept, duplicateRefusals, giveUpPlan, keepSigned, keptPayment, paymentDigest, paymentFor, paymentsKnown, readyToKeep, tidyKept, x402Facts, x402Rows } from "./x402-unfinished.js";

/** Base's x402 network name (CAIP-2), under its v0.3 name; every chain's is in src/chains.js. */
export const BASE_NETWORK = evmChain("base").x402.caip2;
export const MAX_AUTH_WINDOW_S = 300;
/**
 * The one exception: a gift-card invoice (src/bitrefill.js). Bitrefill asks for an 1800 s authorization (seen 2026-10-15 on
 * Polygon), and there the price and the payee are both pinned and approved before anything is signed, so a longer window only gives
 * Bitrefill more time to collect that same payment. `pay` accepts it only with both bound; every other payment keeps 300 s.
 */
export const GIFTCARD_AUTH_WINDOW_S = 1800;
/** The chains this kit pays x402 on: every chain in the registry with the `x402` feature. */
export const PAY_CHAINS = chainsWith("x402");

// Headers the x402 exchange itself uses (v1 and v2), and our own user-agent: a
// caller's value would break or spoof the payment, so they are refused.
export const RESERVED_HEADERS = ["x-payment", "x-payment-response", "payment-signature", "payment-required", "payment-response", "user-agent"];

const CHAIN_RULES = ["chain_not_allowed"];

/**
 * The chain a payment is made on. The owner's policy decides (chain binding):
 * an explicit chain must be one the policy allows, and with no chain given the
 * policy's ONE chain is used. A policy that names more than one needs an explicit
 * chain. An owner who chose no chains gets the kit's default one, as every other
 * command does (evmChainFor). Returns
 * `{ chain, refusals }` (refusals: nothing may be reserved). Throws on a chain
 * name this kit does not know, or a missing chain when two are allowed.
 */
export function resolvePayChain(policy, requested) {
  let chain = requested === undefined || requested === null ? undefined : String(requested).toLowerCase();
  if (chain !== undefined && !isKnownChain(chain)) throw new Error(`pay supports --chain ${PAY_CHAINS.join("|")} (got "${requested}")`);
  if (chain === undefined) {
    if (!Array.isArray(policy?.chains)) chain = DEFAULT_EVM_CHAIN;
    else if (policy.chains.length === 1) chain = policy.chains[0];
    else throw new Error(`this agent may spend on ${policy.chains.join(" and ")}: say which with --chain ${policy.chains.join("|")}`);
  }
  const refusals = evaluate(policy, { usd: 1e-6, chain }, { usd: 0, unreadable: [] }).filter((r) => CHAIN_RULES.includes(r.rule));
  // A chain the owner chose that x402 does not run on (BNB Chain: its USDC cannot sign an EIP-3009 authorization, and no facilitator
  // serves it) is a plain refusal, not a payment attempt on a chain the kit has no way to pay on.
  if (chain !== undefined && isKnownChain(chain) && !PAY_CHAINS.includes(chain) && !refusals.length) {
    refusals.push({ rule: "x402_not_on_chain", limit: PAY_CHAINS, observed: chain, message: `x402 payments are not available on ${labelOf(chain)}; they work on ${labelList(PAY_CHAINS)}. A bot on ${labelOf(chain)} pays with \`send\` or \`checkout\`.` });
  }
  return { chain, refusals };
}

// x402 v1 servers say `maxAmountRequired` (not `amount`) and name networks by a short name ("base" / "solana").
// Every check below runs on a normalized view, so v1 and v2 pass the SAME guard.
// Only the v1 names the x402 library can SIGN for: its table of v1 networks has base and polygon but no arbitrum, so a v1 offer on
// Arbitrum is refused (v2, the CAIP-2 form, works there).
const v1Signable = (key) => {
  const c = getChain(key);
  return c.kind === "solana" || (Boolean(c.x402.v1Name) && EVM_NETWORK_CHAIN_ID_MAP[c.x402.v1Name] === c.chainId);
};
const V1_NETWORKS = Object.fromEntries(PAY_CHAINS.filter(v1Signable).map((k) => [getChain(k).x402.v1Name, getChain(k).x402.caip2]));

/** The requirement as the guard sees it: canonical CAIP-2 network, atomic amount, same window/asset/payTo. */
export function view(req, version) {
  const v1 = version === 1;
  return {
    network: v1 ? V1_NETWORKS[req.network] : req.network, // v1: only the registry's short names are understood
    asset: req.asset,
    amount: v1 ? req.maxAmountRequired : req.amount,
    maxTimeoutSeconds: req.maxTimeoutSeconds,
    payTo: req.payTo,
    extra: req.extra,
    raw: req,
  };
}
// The server's amount is atomic USDC (the chain's USDC decimals, 6): digits only, positive, and small
// enough to convert to dollars exactly (src/amount.js, the same on every chain).
// Anything else is refused, never rounded or coerced.
const MAX_UNITS = BigInt(Number.MAX_SAFE_INTEGER);
const unitsOf = (v) => {
  // No leading zeros: the signed value must be the same string the server sent.
  if (typeof v.amount !== "string" || !/^[1-9][0-9]{0,15}$/.test(v.amount)) throw new Error("amount is not a string of digits");
  const units = BigInt(v.amount);
  if (units <= 0n || units > MAX_UNITS) throw new Error("amount is not a positive USDC amount");
  return units;
};
const usdOf = (v, decimals = USDC_DECIMALS) => unitsToUsd(unitsOf(v), decimals);
/**
 * Does this offer ask for the chain's default stable (USDC) on that chain's x402 network? Only the default stable, even where
 * another stable can sign an EIP-3009 authorization too (Arbitrum's USDT0): the ledger and the owner's card say USDC.
 */
const acceptsEvmStable = (key) => (v) => {
  const c = evmChain(key);
  const s = stableByAddress(key, String(v.asset));
  return v.network === c.x402.caip2 && s !== null && s.symbol === c.defaultStable && s.eip3009 === true;
};

// A settlement receipt names a transaction only in that chain's own form.
const EVM_TX_ID = /^0x[0-9a-fA-F]{64}$/;
const TX_ID = { ...Object.fromEntries(evmChainKeys().map((k) => [k, EVM_TX_ID])), solana: /^[1-9A-HJ-NP-Za-km-z]{64,88}$/ };
export const validTxId = (chainName, tx) => (typeof tx === "string" && TX_ID[chainName]?.test(tx) ? tx : null);

/** The receipt as stored and printed: only checked or cleaned fields, never the raw header. */
function settlementView(raw, chainName) {
  if (!raw || typeof raw !== "object") return { success: false, transaction: null, note: "the payment receipt header could not be read" };
  const transaction = validTxId(chainName, raw.transaction);
  return {
    success: raw.success === true,
    transaction,
    network: cleanOrNull(raw.network, 80),
    payer: cleanOrNull(raw.payer, 100),
    ...(raw.transaction !== undefined && raw.transaction !== null && !transaction ? { note: "the receipt's transaction id is not in this chain's form; not shown" } : {}),
  };
}

/** Refusals carry server text in `observed`: keep it short and on one line. */
const cleanObserved = (o) => (typeof o === "string" ? clean(o, 120) : o && typeof o === "object" && !Array.isArray(o) ? clean(JSON.stringify(o), 120) : o);
const cleanRefusals = (list) => list.map((r) => ({ ...r, observed: cleanObserved(r.observed), message: clean(r.message, 400) }));

/** The signed payload was built but is not what was approved. It is NOT sent and NOT released. */
class SignedPayloadRejected extends Error {
  constructor(problems) {
    super(`signed payment did not match what was approved: ${problems.join("; ")}`);
    this.problems = problems;
  }
}

/** "use --chain solana to pay on Solana": the other chains a payment can be made on instead of `key`. */
const elsewhere = (key) => `use ${PAY_CHAINS.filter((k) => k !== key).map((k) => `--chain ${k} to pay on ${labelOf(k)}`).join(" or ")}`;

/** EVM checks on the requirements alone, before anything is reserved or signed. Returns refusals. */
const evmPreSign = (key) => (v) => {
  const out = [];
  const label = labelOf(key);
  // @x402/evm signs a permit2 offer through a payload with no validBefore: it could
  // not be bounded, and would be signed and then counted for nothing. EIP-3009 only.
  const method = v.extra?.assetTransferMethod;
  if (method !== undefined && method !== "eip3009") {
    out.push({ rule: "transfer_method", limit: "eip3009", observed: method, message: "the server asks for a transfer method other than an EIP-3009 authorization; this kit signs EIP-3009 authorizations and nothing else" });
  }
  if (typeof v.payTo !== "string" || !isAddress(v.payTo)) {
    out.push({ rule: "pay_to", limit: `a ${label} address`, observed: v.payTo ?? null, message: `the recipient is not a valid ${label} address` });
  }
  return out;
};

/**
 * A signer for the x402 library whose `method` looks for the local stop as its last step before the signature (the library does its own
 * reads in between). The library wraps what is thrown, so the refusal is kept in `held` for `pay` to throw as it is.
 */
const stopAware = (signer, method, held) => ({
  ...signer,
  [method]: async (...args) => {
    try {
      if (!signer.looksForStop) assertNotStopped(); // a signer behind an adapter looks itself, right before the signature
      return await signer[method](...args);
    } catch (err) {
      // The kit's own errors (a stop at any point before the signature, or what a signer adapter answered) are thrown as they are.
      if (err instanceof Refused || err instanceof SignerAwaiting || err instanceof SignerUnknown) held.refused = err;
      throw err;
    }
  },
});

/** `payer`: { adapter, address } (evmAccountAdapter). The adapter holds each authorization to `held.expect`, set from the reservation below. */
const evmX402Chain = (key, payer, scheme, windowS = MAX_AUTH_WINDOW_S, held = {}, c = evmChain(key), stable = c.stables[c.defaultStable], stoppable = stopAware(typedDataSigner(payer, () => ({ purpose: "x402_payment_authorization", expect: held.expect, requestId: held.requestId })), "signTypedData", held)) => ({
  name: key,
  maxWindowS: windowS,
  decimals: stable.decimals,
  assetSymbol: stable.symbol,
  held,
  scheme: scheme ?? new ExactEvmScheme(stoppable),
  schemeV1: scheme ?? new ExactEvmSchemeV1(stoppable),
  v1Network: c.x402.v1Name,
  networkPattern: c.x402.caip2,
  walletUrl: explorerAddress(key, payer.address),
  asset: stable.address,
  accepts: acceptsEvmStable(key),
  limit: `${stable.symbol} on ${c.x402.caip2}`,
  refusal: `only ${stable.symbol} on ${c.label} is paid on this chain (${elsewhere(key)})`,
  signedThing: "authorization",
  preSign: evmPreSign(key),
  txUrl: (hash) => explorerTx(key, hash),
  // Belt and braces: check what was actually signed, before it is sent anywhere.
  async afterSign({ paymentPayload, selectedRequirements }, { units, version }, seen) {
    const req = view(selectedRequirements, version);
    const auth = paymentPayload?.payload?.authorization;
    const problems = [];
    const validBefore = Number(auth?.validBefore);
    const left = validBefore - Date.now() / 1000;
    if (!Number.isFinite(validBefore) || left > windowS + 30) {
      seen.push({ rule: "authorization_window", limit: windowS, observed: Number.isFinite(left) ? Math.round(left) : "unknown", message: "the signed authorization would stay valid too long (or its expiry could not be read); it was not sent" });
      problems.push(`the signed authorization would stay valid ${Number.isFinite(left) ? `${Math.round(left)} s` : "for an unknown time"} (limit ${windowS} s)`);
    }
    if (units === null || String(auth?.value) !== units.toString()) problems.push(`the signed authorization is for ${clean(auth?.value ?? "an unknown amount", 40)} atomic units, reserved ${units}`);
    if (typeof auth?.to !== "string" || auth.to.toLowerCase() !== String(req.payTo).toLowerCase()) problems.push("the signed authorization does not pay the recipient that was reserved");
    if (typeof auth?.from !== "string" || auth.from.toLowerCase() !== payer.address.toLowerCase()) problems.push("the signed authorization is not from this wallet");
    // What `reconcile` asks the token contract about later (authorizationState): whether this authorization was used, or never can be.
    const info = {
      auth_from: isAddress(auth?.from ?? "") ? auth.from : null,
      auth_nonce: /^0x[0-9a-fA-F]{64}$/.test(auth?.nonce) ? auth.nonce : null,
      auth_valid_before: Number.isSafeInteger(validBefore) ? validBefore : null,
      auth_asset: stable.address,
    };
    // Signed, so it stays counted (never released), exactly like a rejected Solana payload.
    if (problems.length) throw Object.assign(new SignedPayloadRejected(problems), { info });
    return info;
  },
});

async function solanaChain({ signer, scheme, rpc, rpcTimeoutMs }) {
  const sol = await import("./x402-solana.js");
  const held = {};
  const s = signer ?? (await sol.solanaSigner(undefined, { expect: () => held.expect, requestId: () => held.requestId }));
  const owner = s.address;
  const stoppable = stopAware(s, "signTransactions", held);
  return {
    name: "solana",
    decimals: USDC_DECIMALS,
    assetSymbol: "USDC",
    held,
    // A hung RPC while the scheme builds the transaction aborts the payment (nothing sent, released).
    scheme: scheme ?? sol.solanaScheme(stoppable, rpcTimeoutMs ? { timeoutMs: rpcTimeoutMs } : {}),
    schemeV1: scheme ?? sol.solanaSchemeV1(stoppable, rpcTimeoutMs ? { timeoutMs: rpcTimeoutMs } : {}),
    v1Network: "solana",
    networkPattern: sol.SOLANA_NETWORK,
    asset: sol.USDC_MINT,
    owner,
    accepts: sol.isSolanaUsdc,
    limit: `USDC (${sol.USDC_MINT}) on ${sol.SOLANA_NETWORK}`,
    refusal: `only USDC on Solana mainnet is paid on this chain (${elsewhere("solana")})`,
    signedThing: "transaction",
    preSign: (v) => sol.preSignRefusals(v, owner),
    txUrl: (sig) => explorerTx("solana", sig),
    walletUrl: explorerAddress("solana", owner),
    // Decode the transaction that was just signed and compare it with what was reserved.
    async afterSign({ paymentPayload, selectedRequirements }, { units, version }) {
      const req = view(selectedRequirements, version);
      // From here on something is signed: ANY failure means "do not send, keep counted".
      let problems;
      let info = null;
      try {
        ({ problems, info } = await sol.inspectSignedTransaction(paymentPayload?.payload?.transaction, { req, owner, units }));
        if (info && !problems.length) {
          try {
            // Bounded: a hung RPC here ends as "signed, not sent, stays counted" (Pending, exit 4).
            problems.push(...(await sol.checkLifetime(info, req, rpc, rpcTimeoutMs ? { timeoutMs: rpcTimeoutMs } : {})));
          } catch (err) {
            problems.push(`could not check the transaction's blockhash (${err.message})`);
          }
        }
      } catch (err) {
        problems = [`could not check the signed transaction (${err.message})`];
      }
      if (problems.length) throw Object.assign(new SignedPayloadRejected(problems.map((p) => clean(p, 300))), { info });
      return info;
    },
  };
}

/**
 * The terms the owner approved, when a price was quoted first (see quoteX402):
 * `maxUsd` is the price the owner saw, `payTo` the payee they saw. A server that
 * asks for more, or names someone else, at pay time is refused before anything
 * is reserved or signed. Undefined = no binding (a call that was never quoted).
 */
function boundTerms({ maxUsd, payTo } = {}) {
  if (maxUsd === undefined) return null;
  if (typeof maxUsd !== "number" || !Number.isFinite(maxUsd) || !(maxUsd > 0)) throw new Error("maxUsd must be a positive number of dollars");
  return { maxUsd, payTo };
}
const samePayee = (a, b) => (String(b).startsWith("0x") ? String(a).toLowerCase() === String(b).toLowerCase() : a === b);

// A price cap for this run alone, in dollars (`max_price` of an MCP tool call, SATO_AGENT_MAX_PRICE_USD). It can only refuse: the
// owner's limits are checked all the same. A cap that cannot be read refuses every offer.
function overRunCap(req, usd, decimals, given = process.env.SATO_AGENT_MAX_PRICE_USD) {
  if (given === undefined) return [];
  const cap = Number(given);
  const readable = Number.isFinite(cap) && cap > 0;
  if (readable && unitsOf(req) <= usdToUnits(cap, decimals)) return [];
  return [{ rule: "price_over_max", limit: readable ? cap : null, observed: usd, message: readable ? `the server asks $${usd}, more than the max price of $${cap} given for this run; nothing was signed` : "the max price given for this run cannot be read; nothing was signed" }];
}

// The one guard. `pay` runs it on every offer and again right before reserving;
// `quoteX402` runs it on every offer before anything is asked of the owner, so
// what is quoted can never drift from what would be paid.
function check(policy, raw, chain, version, bound = null) {
  const req = view(raw, version);
  // x402 only pairs an offer with a signer by scheme name; this kit has "exact".
  if (req.raw?.scheme !== "exact") {
    return [{ rule: "scheme", limit: "exact", observed: req.raw?.scheme ?? null, message: "the server asks for a payment scheme other than \"exact\"; this kit signs \"exact\" payments and nothing else" }];
  }
  if (!chain.accepts(req)) {
    return [{ rule: "asset", limit: chain.limit, observed: `${raw.asset} on ${raw.network}`, message: chain.refusal }];
  }
  // Must be a real integer: the signing code computes `now + maxTimeoutSeconds`,
  // and a string "300" would concatenate into an authorization valid for millennia.
  const w = req.maxTimeoutSeconds;
  const maxW = chain.maxWindowS ?? MAX_AUTH_WINDOW_S;
  if (!(typeof w === "number" && Number.isInteger(w) && w > 0 && w <= maxW)) {
    return [{ rule: "authorization_window", limit: maxW, observed: req.maxTimeoutSeconds, message: `the server asks for a payment authorization valid for ${clean(JSON.stringify(req.maxTimeoutSeconds) ?? "an unknown time", 40)}s; the limit is ${maxW}s` }];
  }
  const extra = chain.preSign?.(req) ?? [];
  if (extra.length) return extra;
  let usd;
  try {
    usd = usdOf(req, chain.decimals);
  } catch {
    return [{ rule: "amount", limit: "positive integer atomic units", observed: req.amount ?? null, message: "the server's amount is not a positive whole number of atomic USDC units that can be counted exactly" }];
  }
  if (bound) {
    if (unitsOf(req) > usdToUnits(bound.maxUsd, chain.decimals)) {
      return [{ rule: "price_changed", limit: bound.maxUsd, observed: usd, message: `the server now asks $${usd}, more than the $${bound.maxUsd} the owner approved; nothing was signed` }];
    }
    if (bound.payTo !== undefined && !samePayee(req.payTo, bound.payTo)) {
      return [{ rule: "payee_changed", limit: bound.payTo, observed: req.payTo, message: "the server now names a different payee than the one the owner approved; nothing was signed" }];
    }
  }
  const over = overRunCap(req, usd, chain.decimals);
  if (over.length) return over;
  return evaluate(policy, { usd, to: req.payTo, chain: chain.name }, spentLast24h());
}

/** What `pay` and `quoteX402` both do first: the owner's chain, and a chain object (no network call, nothing signed). */
async function prepare({ chain: requestedChain, headers, account, adapter, signer, scheme, rpc, rpcTimeoutMs, windowS = MAX_AUTH_WINDOW_S }) {
  const policy = loadPolicy();
  const { chain: chainName, refusals } = resolvePayChain(policy, requestedChain);
  // No limits, no chains chosen, or a chain the owner did not choose: nothing reserved, nothing fetched.
  if (refusals.length) throw new Refused(refusals);
  const reserved = Object.keys(headers).filter((k) => RESERVED_HEADERS.includes(k.toLowerCase()));
  if (reserved.length) throw new Error(`header ${reserved.join(", ")} is reserved for the payment exchange`);
  const chain = isEvm(chainName) ? evmX402Chain(chainName, await evmAccountAdapter({ given: adapter, account }), scheme, windowS) : await solanaChain({ signer, scheme, rpc, rpcTimeoutMs });
  return { policy, chain };
}

// The request, built the same way for the quote and for the payment.
const requestInit = ({ method, body, headers, timeoutMs }) => ({ method, body, headers: { ...headers, "user-agent": userAgent() }, signal: AbortSignal.timeout(timeoutMs) });

const MAX_OFFERS = 20; // a server's list is capped: only this many offers are read
const MAX_REFUSALS = 10;

/**
 * Ask what `url` would charge, WITHOUT paying: one unpaid request, made the way
 * `pay` makes it (same method, body, headers, user-agent and timeout). Nothing is
 * reserved, nothing is signed.
 *
 * Returns `{ status, free, chain, offers, refusals, ... }`:
 *   - `free: true` when the server did not answer 402 (it did not ask for payment);
 *     then `body` and `content_type` carry its answer (untrusted content).
 *   - `offers`: the 402 offers this agent could pay, cheapest first. Each runs
 *     through the SAME guard `pay` uses (`check`), so an offer on another chain or
 *     asset, over a limit, to a payee the owner did not allow, or with a window
 *     or transfer method the kit will not sign, is not an offer. Each is
 *     `{ usd, pay_to, network, version, chain, amount_atomic }`.
 *   - `refusals`: why the others are not (and, with no offers, why nothing can be paid).
 * The terms are read by x402's own parser (`x402HTTPClient.getPaymentRequiredResponse`,
 * exported by @x402/fetch, the code `pay` runs): the v2 `PAYMENT-REQUIRED` header
 * (decodePaymentRequiredHeader in @x402/core/http), else a v1 JSON body
 * `{ x402Version: 1, accepts }`. Everything the server sent is cleaned (src/text.js).
 */
export async function quoteX402(url, { chain: requestedChain, method = "GET", body, headers = {}, account, adapter, signer, scheme, rpc, rpcTimeoutMs, fetchImpl = fetch, timeoutMs = 60_000 } = {}) {
  const { policy, chain } = await prepare({ chain: requestedChain, headers, account, adapter, signer, scheme, rpc, rpcTimeoutMs });
  // The quote goes out BEFORE the owner approves. A GET is the request itself (safe to
  // repeat). Any other method could DO something, and its body and headers (an API key)
  // are the owner's to release: so the quote asks with the same method, an empty JSON
  // body and none of the caller's headers. If that does not show the terms, the result is
  // `unquoted` (never `free`), and the real request only goes out after approval.
  const verb = String(method).toUpperCase();
  // PUT, PATCH and DELETE change or remove something on their first request: no unpaid ask
  // at all; the price is unknown until the real request, after approval.
  if (["PUT", "PATCH", "DELETE"].includes(verb)) return { status: null, chain: chain.name, free: false, unquoted: true, offers: [], refusals: [] };
  // A GET with the caller's headers (often an API key) asks WITHOUT them: those headers go
  // out only after the Sato Hub check, the owner's gate and approval. A POST asks with an
  // empty JSON body and none of the caller's headers.
  const probeOnly = verb !== "GET" || Object.keys(headers).length > 0;
  const withBody = verb === "POST";
  const init = probeOnly
    ? requestInit({ method: verb, body: withBody ? "{}" : undefined, headers: withBody ? { "content-type": "application/json" } : {}, timeoutMs })
    : requestInit({ method, body, headers, timeoutMs });
  // Built as a Request, exactly as wrapFetchWithPayment builds the one `pay` sends.
  const res = await fetchImpl(new Request(url, init));
  let text = "";
  try {
    text = await res.text();
  } catch (err) {
    text = res.status === 402 ? "" : `(the response body could not be read: ${clean(err.message, 200)})`;
  }
  const base = { status: res.status, chain: chain.name };
  if (res.status !== 402) {
    // An empty-body probe that gets no 402 says nothing about the real request: unquoted, not free.
    if (probeOnly) return { ...base, free: false, unquoted: true, offers: [], refusals: [] };
    return { ...base, free: true, offers: [], refusals: [], content_type: cleanOrNull(res.headers.get("content-type"), 200), body: text };
  }
  const unreadable = (why) => ({ ...base, free: false, offers: [], refusals: [{ rule: "terms_unreadable", limit: "x402 v1 or v2 payment terms", observed: null, message: `the server answered 402 but its payment terms could not be read (${why}); nothing was paid` }] });

  let parsedBody;
  try {
    parsedBody = text ? JSON.parse(text) : undefined;
  } catch {
    /* not JSON: a v2 server carries its terms in the header */
  }
  let required;
  try {
    required = new x402HTTPClient(new x402Client()).getPaymentRequiredResponse((name) => res.headers.get(name), parsedBody);
  } catch (err) {
    return unreadable(clean(err.message, 120));
  }
  const version = required?.x402Version ?? 2;
  if ((version !== 1 && version !== 2) || !Array.isArray(required.accepts)) return unreadable(version === 1 || version === 2 ? "no list of offers" : `x402 version ${clean(JSON.stringify(version) ?? "unknown", 20)} is not supported`);

  const found = [];
  const refusals = [];
  required.accepts.slice(0, MAX_OFFERS).forEach((raw, index) => {
    try {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("an offer is not an object");
      const r = check(policy, raw, chain, version);
      if (r.length) return refusals.push(...cleanRefusals(r));
      const req = view(raw, version);
      const units = unitsOf(req);
      found.push({ index, units, offer: { usd: unitsToUsd(units, chain.decimals), pay_to: clean(req.payTo, 100), network: req.network, version, chain: chain.name, amount_atomic: units.toString() } });
    } catch (err) {
      refusals.push(...cleanRefusals([{ rule: "terms_unreadable", limit: "x402 v1 or v2 payment terms", observed: null, message: `an offer could not be read (${clean(err.message, 120)})` }]));
    }
  });
  found.sort((a, b) => (a.units < b.units ? -1 : a.units > b.units ? 1 : a.index - b.index));
  const offers = found.map((f) => f.offer);
  if (!offers.length && !refusals.length) refusals.push({ rule: "no_offer", limit: "at least one offer", observed: 0, message: "the server asked for payment but offered nothing" });
  return { ...base, free: false, version, offers, refusals: refusals.slice(0, MAX_REFUSALS) };
}

/**
 * Pay for `url`. `chain` is "base" or "solana"; when it is left out, the one
 * chain the owner's policy allows (see resolvePayChain). `account` / `scheme`
 * (Base) and `signer` / `scheme` / `rpc` / `rpcTimeoutMs` (Solana) are for tests;
 * by default they come from the agent's own wallet and SATO_AGENT_SOLANA_RPC.
 */
export async function pay(url, { chain: requestedChain, method = "GET", body, headers = {}, maxUsd, payTo, account, signer, scheme, rpc, rpcTimeoutMs, fetchImpl = fetch, timeoutMs = 60_000, tag, authWindowS, known, adapter } = {}) {
  // `tag`: plain fields a caller adds to the ledger line (a purchase's kind and invoice id). Never a secret.
  const tagFields = tag && typeof tag === "object" ? Object.fromEntries(Object.entries(tag).map(([k, v]) => [k, clean(v, 120)])) : {};
  const bound = boundTerms({ maxUsd, payTo }); // the price (and payee) the owner approved, if one was quoted first
  // The longer gift-card window only with BOTH the price and the payee bound (see GIFTCARD_AUTH_WINDOW_S); any other value is refused.
  if (authWindowS !== undefined && !(authWindowS === GIFTCARD_AUTH_WINDOW_S && bound && bound.payTo !== undefined)) {
    throw new Error(`authWindowS ${authWindowS} is only allowed as ${GIFTCARD_AUTH_WINDOW_S}, with the price and the payee bound`);
  }
  const { policy, chain } = await prepare({ chain: requestedChain, headers, account, adapter, signer, scheme, rpc, rpcTimeoutMs, windowS: authWindowS ?? MAX_AUTH_WINDOW_S });

  // An earlier payment for this same request is in the way: refused before anything is asked. `reserve` looks again under its locks.
  const request = { method, url, body };
  const digests = digestsOf(request, headers);
  const soFar = read();
  const knownThen = known ?? paymentsKnown(soFar); // `known`: the same, from when the command started (it asked the price and the owner since)
  const before = duplicateRefusals(soFar, request, Date.now(), knownThen);
  if (before.length) throw new Refused(before);
  tidyKept(soFar);
  // A purchase has its own way to its goods (`giftcard status`), so its signed payment is not kept for another ask.
  const keeps = !tagFields.purchase;

  const seen = [];
  const guard = (version, reqs) =>
    reqs.filter((req) => {
      const r = check(policy, req, chain, version, bound);
      seen.push(...cleanRefusals(r));
      return r.length === 0;
    });

  const client = x402Client.fromConfig({
    schemes: [
      { network: chain.networkPattern, client: chain.scheme },
      // v1 servers: same guard, same hooks. Where the x402 library has no v1 network of this name (Arbitrum) the guard still sees the
      // offer first and refuses it (V1_NETWORKS has no such name), so the library is never asked to sign it.
      { x402Version: 1, network: chain.v1Network, client: chain.schemeV1 },
    ],
    policies: [guard],
    // A quoted price is a price: when the owner approved one, the cheapest offer inside it is
    // taken (the offer that was quoted), not whichever the server lists first.
    ...(bound ? { paymentRequirementsSelector: (ver, accepts) => accepts.reduce((best, r) => (BigInt(view(r, ver).amount) < BigInt(view(best, ver).amount) ? r : best)) } : {}),
    // x402's built-in controls ($1 default, default assets) run before policies and
    // would answer for the owner. The guard is stricter (USDC on one chain only, short
    // authorization windows) and applies the owner's limits, so it is the only
    // control, and every refusal names its rule.
    spendControls: false,
  });

  let entry = null;
  let units = null; // atomic USDC reserved for the payment being created
  let signedInfo = null; // Solana: the payer signature etc. of the transaction that was signed
  let rejected = null; // the signed payload that did not match; it stays counted
  let stoppedAfter = null; // the kit was stopped between the signature and the request; it stays counted
  let signed = false; // the payload was built AND passed the checks: it may be sent, so it must stay counted
  let version = 2; // x402 protocol version of the payment being made
  let heldBack = null; // why a signed payment was not sent; it stays counted
  client.onBeforePaymentCreation(async ({ paymentRequired, selectedRequirements: raw }) => {
    if (signed || rejected || stoppedAfter || heldBack) return { abort: true, reason: "this run has already signed a payment" };
    version = paymentRequired?.x402Version ?? 2;
    const pre = check(loadPolicy(), raw, chain, version, bound);
    if (pre.length) {
      seen.push(...cleanRefusals(pre));
      return { abort: true, reason: pre.map((x) => x.rule).join(",") };
    }
    const req = view(raw, version);
    if (keeps) readyToKeep(); // a folder that cannot take the signed payment stops it here, while nothing is signed
    try {
      entry = await reserve(loadPolicy(), { ...tagFields, kind: "x402", chain: chain.name, asset: chain.assetSymbol, usd: usdOf(req, chain.decimals), to: req.payTo, url, ...digests }, (ledger) => duplicateRefusals(ledger, request, Date.now(), knownThen));
      units = unitsOf(req);
      // What the signer is told this payment is: from the reservation and the pinned asset, never from the signed payload.
      // The latest expiry: the window the owner's chain allows, with the same margin the check after signing uses.
      chain.held.expect = { chain: chain.name, asset: chain.asset, amountUnits: units, recipient: req.payTo, maxValidBefore: Math.floor(Date.now() / 1000) + (chain.maxWindowS ?? MAX_AUTH_WINDOW_S) + 30 };
      chain.held.requestId = requestIdFor(entry);
    } catch (err) {
      if (err instanceof Refused) {
        seen.push(...err.refusals);
        return { abort: true, reason: err.refusals.map((x) => x.rule).join(",") };
      }
      throw err;
    }
  });
  client.onAfterPaymentCreation(async (ctx) => {
    // Throwing here fires the failure hook and the payload is never sent.
    try {
      signedInfo = await chain.afterSign(ctx, { units, version }, seen);
    } catch (err) {
      if (err instanceof SignedPayloadRejected && entry) {
        // Signed, so it stays counted: write down what was signed, and do not send it.
        rejected = err;
        signedInfo = err.info ?? null;
        record({ id: entry.id, status: "signed_not_sent", chain: chain.name, reason: clean(err.problems.join("; "), 600), ...signedInfo });
      }
      throw err;
    }
    const holdBack = (why) => {
      heldBack = why;
      if (entry) {
        dropKept(entry.id);
        record({ id: entry.id, status: "signed_not_sent", chain: chain.name, reason: why, ...signedInfo });
      }
      return new Error(why);
    };
    // The header that will carry it, made by the library's own function from this payload. It is kept BEFORE the request goes out: an
    // answer that is lost can then be asked for again with this payment, not with a new one.
    const [header, value] = Object.entries(new x402HTTPClient(client).encodePaymentSignatureHeader(ctx.paymentPayload))[0];
    if (entry && keeps) {
      try {
        keepSigned(entry.id, { header, value });
      } catch (err) {
        throw holdBack(`the signed payment could not be saved on this computer (${clean(err.code ?? "error", 40)})`);
      }
    }
    // Another run takes a reservation older than IN_FLIGHT_MS for one that ended without signing, so a run that slept that long sends nothing.
    if (entry && Date.now() - Date.parse(entry.ts) > IN_FLIGHT_MS / 2) throw holdBack("it took too long from the check of the limits to the signature");
    // The last look before the request that carries it: signed, so it stays counted, and it is not sent.
    try {
      assertNotStoppedBeforeSending(`A payment of ${entry?.usd} USDC to ${entry?.to}`, { chain: chain.name, usd: entry?.usd, pay_to: entry?.to, ...signedInfo, explorer: chain.walletUrl });
    } catch (err) {
      stoppedAfter = err;
      if (entry) {
        dropKept(entry.id);
        record({ id: entry.id, status: "signed_not_sent", chain: chain.name, reason: "kit_stopped", ...signedInfo });
      }
      throw err;
    }
    // Record the signature BEFORE the request that carries the payment is sent.
    if (entry) record({ id: entry.id, status: "signed", chain: chain.name, x402_version: version, payment_hmac: paymentDigest(value), ...signedInfo });
    signed = true;
  });
  client.onPaymentCreationFailure(async () => {
    if (signed || rejected || stoppedAfter || heldBack) return; // something was signed: it stays counted
    // Nothing was signed, or the line of its signature could not be written, so it never left this process: the reservation can be released.
    if (entry) {
      dropKept(entry.id);
      if (holdOpen(entry, chain.held.refused)) return; // still open at the signer: it stays counted
      release(entry, "payment could not be created; nothing signed");
    }
    entry = null;
  });

  const paidFetch = wrapFetchWithPayment(fetchImpl, client);
  let res;
  try {
    res = await paidFetch(url, requestInit({ method, body, headers, timeoutMs }));
  } catch (err) {
    if (rejected) {
      throw new Pending(`A payment of ${entry.usd} USDC to ${entry.to} was signed, but the signed ${chain.signedThing} did not match what was reserved (${rejected.problems.join("; ")}). It was NOT sent.`, {
        sent: false,
        chain: chain.name,
        usd: entry.usd,
        pay_to: entry.to,
        problems: rejected.problems,
        ...signedInfo,
        explorer: chain.walletUrl,
      });
    }
    if (stoppedAfter) throw stoppedAfter;
    if (heldBack) {
      throw new Pending(`A payment of ${entry.usd} USDC to ${entry.to} was signed and NOT sent: ${heldBack}.`, { sent: false, chain: chain.name, usd: entry.usd, pay_to: entry.to, ...signedInfo, explorer: chain.walletUrl });
    }
    if (signed && entry) {
      // Signed and (possibly) sent, then the request failed: a reset connection, a timeout,
      // a dropped answer. The server may have the payment and may still settle it. It stays
      // counted, and the caller must not retry.
      const why = clean(err.message, 300); // fetch/x402 errors can echo server input
      record({ id: entry.id, status: "signed_unconfirmed", chain: chain.name, reason: why });
      throw new Pending(`A payment of ${entry.usd} USDC to ${entry.to} was signed and sent, but the request failed before an answer arrived (${why}).`, {
        chain: chain.name,
        usd: entry.usd,
        pay_to: entry.to,
        ...signedInfo,
        explorer: chain.walletUrl,
        payment: "unknown",
        payment_basis: null,
        delivery: keeps ? "awaiting" : "unknown",
        ledger_id: entry.id,
        collect: keeps,
      });
    }
    // Stopped or refused right before the signature (released above), or still open at the signer (kept, above).
    if (chain.held.refused && (!entry || chain.held.refused instanceof SignerAwaiting || chain.held.refused instanceof SignerUnknown)) throw chain.held.refused;
    if (!entry && seen.length) throw new Refused(seen);
    // Solana: x402 drops offers on networks other than mainnet before the guard sees them.
    if (!entry && chain.name === "solana" && /No network\/scheme registered/.test(err.message)) {
      throw new Refused([{ rule: "asset", limit: chain.limit, observed: "no offer on this network", message: chain.refusal }]);
    }
    if (err instanceof Error) err.message = clean(err.message, 500); // x402/viem errors can echo server input
    throw err; // nothing was signed
  }

  const { settlement, settled } = receiptOf(res, chain.name);
  // Two facts, two lines: what the server says about the payment, at once, and whether its answer arrived whole, once it was read.
  if (entry) record({ id: entry.id, status: settled ? "confirmed" : "signed_unsettled", chain: chain.name, http_status: res.status, tx: settlement?.transaction ?? null, delivery: keeps ? (res.ok ? "unknown" : "failed") : null });
  const { text: bodyText, cut } = await bodyOf(res);
  const delivery = entry && keeps ? (res.ok && !cut ? "delivered" : "failed") : null;
  if (delivery) {
    try {
      record({ id: entry.id, delivery, body_cut: cut });
      if (delivery === "delivered") dropKept(entry.id);
    } catch {
      /* The answer is here and is given out. The ledger then says that the delivery is not known, which stops a second payment. */
    }
  }
  const facts = x402Facts({ ...(entry ? tagFields : {}), status: !entry ? "failed" : settled ? "confirmed" : "signed_unsettled", http_status: res.status, delivery });

  return {
    status: res.status,
    chain: chain.name,
    network: chain.networkPattern,
    asset: chain.asset,
    signed: Boolean(entry),
    settled,
    usd: entry?.usd ?? 0,
    amount_atomic: entry && units !== null ? units.toString() : null,
    pay_to: entry?.to ?? null,
    signature: signedInfo?.payer_signature ?? null, // Solana: this wallet's signature on the transaction
    settlement,
    explorer: settled ? chain.txUrl(settlement.transaction) : (entry ? chain.walletUrl ?? null : null),
    content_type: cleanOrNull(res.headers.get("content-type"), 200),
    x402_version: version,
    payment: facts.payment,
    payment_basis: facts.payment_basis,
    delivery: facts.delivery,
    body_cut: cut,
    ledger_id: entry?.id ?? null,
    collect: Boolean(entry && keeps && delivery !== "delivered"),
    body: bodyText,
  };
}

/** What the server's receipt header says. Settled only with a success flag AND a transaction id in this chain's own form. */
function receiptOf(res, chainName) {
  const header = res.headers.get("PAYMENT-RESPONSE") || res.headers.get("X-PAYMENT-RESPONSE");
  if (!header) return { settlement: null, settled: false };
  let raw = null;
  try {
    raw = decodePaymentResponseHeader(header);
  } catch {
    /* unreadable: settlementView says so, and the raw header is never echoed */
  }
  const settlement = settlementView(raw, chainName);
  return { settlement, settled: Boolean(settlement.success && settlement.transaction) };
}

/** The body as text. One that breaks off must not turn a signed payment into a plain error: `cut` says so. */
async function bodyOf(res) {
  try {
    return { text: await res.text(), cut: false };
  } catch (err) {
    return { text: `(the response body could not be read: ${clean(err.message, 200)})`, cut: true };
  }
}

/**
 * Ask again for the answer to a payment that was already signed (`pay … --collect`): one request, the same as the first one, with the
 * same signed payment in the same header. Nothing is signed here: no key is opened, and the x402 library is not in the way, so a
 * server that asks for payment again gets none.
 *
 * It sends a payment, so the owner's stop, the payments module, the seal and the owner's limits are asked as before any other
 * send. It asks for NO new approval: the first payment had the one it needed, and nothing the owner said yes to can differ. The amount,
 * the payee, the nonce or the transaction's bytes, and the expiry are inside the signature. The value that is sent is the one whose
 * digest the ledger recorded with the signature. The link, method, body and headers are the same by their digests. It can settle once
 * (see the head of this file), and that once was counted when it was reserved.
 *
 * `dryRun`: every check, and nothing sent. Throws Refused when there is nothing to collect, and Pending when no answer arrives again.
 */
export async function collect(url, { chain, method = "GET", body, headers = {}, dryRun = false, fetchImpl = fetch, timeoutMs = 60_000 } = {}) {
  const reservedHeaders = Object.keys(headers).filter((k) => RESERVED_HEADERS.includes(k.toLowerCase()));
  if (reservedHeaders.length) throw new Error(`header ${reservedHeaders.join(", ")} is reserved for the payment exchange`);
  const now = Date.now();
  const ledger = read();
  const found = paymentFor(ledger, { method, url, body }, now);
  // A payment that only has the same link is refused below, so the limits are not asked about it.
  const row = found && !found.unsure ? found.row : null;
  // Where its own amount is in the 24-hour total (it is, while it is unfinished, however old), it is not counted twice.
  const spent = spentLast24h(now);
  const own = row ? spentUsdIn(ledger.rows.filter((r) => r.id === row.id), now) : 0;
  const policy = loadPolicy();
  const refused = row ? evaluate(policy, { usd: row.usd, to: row.to, chain: row.chain, kind: "x402" }, { ...spent, usd: Math.max(0, spent.usd - own) }) : [];
  const outside = kindRefusal(policy, "x402");
  if (outside) refused.push(outside);
  if (refused.length) throw new Refused(refused);
  const why = collectRefusal(found, { chain, headers });
  if (why) throw new Refused([why]);

  const about = { chain: row.chain, usd: row.usd, pay_to: row.to, ledger_id: row.id, signed_at: row.first_ts };
  const { payment, payment_basis, delivery: before } = x402Facts(row);
  if (dryRun) return { ...about, dry_run: true, new_signature: false, payment, payment_basis, delivery: before };

  const kept = keptPayment(row);
  if (!isKnownChain(row.chain) || !kept) throw new Error("the signed payment could not be read; nothing was sent");
  const walletUrl = row.auth_from ? explorerAddress(row.chain, row.auth_from) : row.tx ? explorerTx(row.chain, row.tx) : null;
  const init = requestInit({ method, body, headers: { ...headers, [kept.header]: kept.value }, timeoutMs });
  let res;
  assertNotStopped();
  try {
    res = await fetchImpl(new Request(url, init)); // the same signed payment again
  } catch (err) {
    throw new Pending(`Asked again for the answer to a payment of ${row.usd} USDC to ${row.to}, with the payment already signed. No answer arrived (${clean(err.message, 300)}). Nothing new was signed.`, {
      ...about,
      explorer: walletUrl ?? undefined,
      new_signature: false,
      payment,
      payment_basis,
      delivery: before,
      collect: true,
      settled: payment === "settled",
    });
  }

  const { settlement, settled } = receiptOf(res, row.chain);
  const { text, cut } = await bodyOf(res);
  const delivered = res.ok && !cut;
  // Under the ledger lock, on the row as it is now: `reconcile` or another ask can have written to it since. What the chain settled is
  // never replaced by a server's word, and a delivery that is written down stays.
  const lineFor = (cur) => ({
    ...(["signed", "signed_unconfirmed", "signed_unsettled"].includes(cur.status) ? { status: settled ? "confirmed" : "signed_unsettled", ...(settlement?.transaction ? { tx: settlement.transaction } : {}) } : {}),
    http_status: res.status,
    delivery: delivered ? "delivered" : "failed",
    body_cut: cut,
    asked_again: true,
  });
  let after = { ...row, ...lineFor(row) };
  try {
    after = withLedgerLock(() => {
      const cur = x402Rows(read()).find((r) => r.id === row.id) ?? row;
      if (cur.delivery === "delivered") return cur;
      record({ id: row.id, ...lineFor(cur) });
      if (delivered) dropKept(row.id);
      return x402Rows(read()).find((r) => r.id === row.id) ?? { ...cur, ...lineFor(cur) };
    });
  } catch {
    /* The answer is here and is given out; the ledger still shows the payment as waiting for it, and it can be asked for again. */
  }
  const facts = x402Facts(after);
  const tx = after.tx ?? settlement?.transaction ?? null;
  return {
    ...about,
    status: res.status,
    new_signature: false,
    settled: facts.payment === "settled",
    payment: facts.payment,
    payment_basis: facts.payment_basis,
    delivery: delivered ? "delivered" : "failed",
    body_cut: cut,
    collect: facts.delivery !== "delivered",
    settlement,
    explorer: tx ? explorerTx(row.chain, tx) : walletUrl,
    content_type: cleanOrNull(res.headers.get("content-type"), 200),
    body: text,
  };
}

/** Write down that the owner gave up the payment for this request. Under the ledger lock, and only while it is still in the way. */
export function giveUp(request, id) {
  return withLedgerLock(() => {
    const plan = giveUpPlan(read(), request);
    if (plan.refusal || plan.row.id !== id) throw new Refused([plan.refusal ?? { rule: "request_changed", limit: null, observed: null, message: "another payment is in the way now; nothing was changed" }]);
    record({ id, given_up: true });
    dropKept(id);
    return x402Rows(read()).find((r) => r.id === id);
  });
}
