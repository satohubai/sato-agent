// Swaps on an EVM chain (src/chains.js decides which) through Sato Hub's swap tool: any two different tokens. The chain's stables, its
// own coin, its wrapped native and its pinned wrapped BTC are its "majors"; anything else is a long-tail token, read from the chain.
//
// Sato Hub's fee is read from the TRANSACTION (the router calldata), whatever Sato Hub's answer says about it: how much, in which of the
// two tokens, and to which address. The router takes it on one side only:
//   from what is sold    flags 0x280
//   from what is bought  FEE_ON_DST 0x40, flags 0x2c0
// No fee, a higher one than published, or one paid to another address never refuses the swap: it is told to the owner (./fee-tier.js).
// The simulation then has to show that no more than that fee goes to any address the fee is paid to.
//
// A token's decimals, symbol and name are read from the chain (never from a resolver): a token with
// no code, or with unreadable decimals, is refused (token_unreadable).
//
// BUYING a long-tail token also runs a sell-back simulation: right after the buy, in one more
// eth_simulateV1, everything the buy delivered is sold back for the token paid with through a live KyberSwap
// route (no Sato fee on that leg; it is only simulated, never sent). The buy runs in one simulated
// block and the sell in the NEXT, with the chain's real prevRandao, so a token that only refuses a
// sale in the block it was bought in does not fail the test. A token that cannot be sold back, a test
// that cannot run, or a round trip that loses a lot is FLAGGED (./warnings.js), never refused: the
// owner chooses. The buy itself still has to pass every check below.
//
// A token that keeps part of every transfer delivers less than the router's minimum, so the buy would
// revert. The kit then measures that tax in its own simulation, lowers the minimum in the transaction
// by the tax and by nothing else, simulates the exact transaction it will sign, and flags the tax.
//
//   plan     ask Sato Hub (onchain_agent_swap, mode build-tx) for an UNSIGNED
//            transaction. Pinned token addresses, strict amounts.
//   verify   nothing is signed until ALL of these hold: the answer is fresh; the
//            venue is KyberSwap and the transaction goes to the pinned Kyber
//            router; the chain's id; value is the amount for an ETH sale and 0
//            otherwise; min_out is computed HERE; the router CALLDATA is decoded and its own fields are checked
//            (the tokens, the amount, who receives the output, the minimum the
//            router itself will enforce, no permit); and OUR OWN simulation
//            (eth_simulateV1 with traceTransfers) of [approve, swap] from the
//            agent's address shows the agent gives up at most amount_in, receives
//            at least min_out, loses nothing else, and pays no more in fees than
//            the calldata says. An answer whose signature does not check out, and
//            anything unusual about the fee, is told to the owner instead.
//   execute  one Base swap at a time (a lock), reserve against the owner's
//            limits, approve the exact amount to the pinned router if the
//            allowance is short, check the plan's age again right before signing
//            the swap, sign it locally with its hash recorded before broadcast,
//            wait for the receipt, read the output actually received, record it.
//
// Sato Hub's response is a SUGGESTION. Its signature proves who produced the
// bytes, not that the transaction is good for the agent; the checks that decide
// are the pinned addresses, the decoded calldata and the kit's own simulation.
// The minimum is written INTO the transaction (desc.minReturnAmount) and the kit
// checks it before signing, so a swap that would pay less than the minimum fails
// onchain instead of completing. The simulation cannot be the only guard: a pool
// can behave differently in a simulation than on the real chain.
//
// Every build-tx call writes a public record at Sato Hub (a receipt row), also
// when only a dry run is wanted. There is no way to ask for a transaction
// without one.
//
// A swap that fails before it is signed, or reverts onchain, gives its
// reservation back. A signed swap whose outcome is unknown (no receipt, a
// broadcast error) stays counted and throws Pending: do not retry.

import { decodeFunctionData, encodeFunctionData, erc20Abi, getAddress, isAddress, parseEventLogs, toHex } from "viem";
import { Pending, Refused, afterSigning } from "../errors.js";
import { assertJobMinimum, requestIdFor } from "../jobs.js";
import { allowanceLeft, assertClientChain, clients, revertFailed, sendFailed, signAndSend } from "../base.js";
import { DEFAULT_EVM_CHAIN, NATIVE_PLACEHOLDER, defaultStable, evmChain, explorerTx, isWrappedBtcId, kyberApiBase, lockName, majorTokens, stableByAddress, wrappedBtcById, wrappedBtcByName, wrappedBtcNameRefusal, wrappedBtcSymbols } from "../chains.js";
import { assertEstimateUnderCap, gasEstimate } from "../gas.js";
import { loadPolicy } from "../policy.js";
import { record, release, reserve } from "../ledger.js";
import { resetQueueFields } from "../outbid.js";
import { withLock } from "../store.js";
import { callTool as satoCallTool, gateView } from "../satohub.js";
import { unitsToUsd } from "../amount.js";
import { approvalLeftOpen, approvalLeftUnsent, approvalMayLand, approvalUnsent, clean, satoPausedMessage, unseenResetNote } from "../text.js";
import { verifiedKitUpdate } from "../kit-update.js";
import { userAgent } from "../version.js";
import { FEE_CEILING_BPS, PUBLISHED_FEE_BPS, TIER_ORDER, feeFindings, feePercent, feeRecipientFinding, pairTier, signatureFinding } from "./fee-tier.js";
import { verifyHubSignature } from "../hub-signature.js";
import { KYBER_ROUTER_ABI, KYBER_SWAP_SELECTOR } from "./kyber-abi.js";
import { readReferral, referralView, referrerRefusalMessage } from "./referral.js";
import { SEVERITY_PCT, finding, hubFindings, severityOf } from "./warnings.js";

// ---------------------------------------------------------------- pinned values

// Every pin below is per chain and lives in src/chains.js. The module works on whichever chain an intent / plan names
// (`intent.chain`, default DEFAULT_EVM_CHAIN = Base); the *_BASE exports are the Base reading of the same pins, kept under their v0.3 names.
const BASE = evmChain("base");
export const WETH_BASE = BASE.wrappedNative.address;
/** The placeholder KyberSwap (and Sato Hub's gate) use for the chain's native coin. */
export { NATIVE_PLACEHOLDER };
/** KyberSwap's MetaAggregationRouterV2 on Base: read from Kyber's own API (routerAddress) and checked onchain. */
export const KYBER_ROUTER_BASE = BASE.kyber.router;

/** The chain an intent, a plan or a deps object is for. */
const chainKeyOf = (x) => x?.chain ?? DEFAULT_EVM_CHAIN;
/** The pinned KyberSwap router / executor of a chain. */
const routerOf = (chain) => evmChain(chain).kyber.router;
const executorOf = (chain) => evmChain(chain).kyber.executor;
/** Where Sato Hub's swap fee goes (inside the venue call; there is no wrapper contract). */
export const SATO_FEE_RECIPIENT = "0xcEE53Eb001d4d1743EF9df333Dcf45bC38622bE9";
/** The most an approval for a token trade says Sato Hub's fee may be: 1% (src/swap/fee-tier.js). More is flagged, not refused. */
export const MAX_SATO_FEE_BPS = FEE_CEILING_BPS;
/**
 * Is this a token Sato Hub prefers to take its fee in? A major that is not the chain's wrapped BTC: a stable, the native coin, the
 * wrapped native. A preference only: a fee taken in another token is accepted, and shown as what it is.
 */
export const isFeeAsset = (t) => Boolean(t?.major) && !t.wrappedBtc;
/** The kit's own fee tier for a swap intent: "stable", "major" or "token". */
export const tierOf = (intent) => pairTier(intent.tokenIn.major ? intent.tokenIn.symbol : null, intent.tokenOut.major ? intent.tokenOut.symbol : null);
export const BASE_CHAIN_ID = BASE.chainId;
export const VENUE = "kyberswap";

/** The "major" assets of a chain. Anything else is a long-tail token, read from the chain. */
export const tokensOf = (chain = DEFAULT_EVM_CHAIN) => majorTokens(chain);
/** Base's majors (USDC, WETH, ETH), under their v0.3 name. */
export const TOKENS = tokensOf("base");

/** KyberSwap's public aggregator API on Base: used only to build the simulated sell-back leg (Sato Hub builds the real swap). */
export const KYBER_API_BASE = kyberApiBase("base");
const KYBER_TIMEOUT_MS = 20_000;
/** The sell-back is only simulated, so it is built with a wide slippage: a revert then means the token cannot be sold, not that the price moved. The round-trip rule decides. */
const SELL_BACK_SLIPPAGE_BPS = 1000;
/** The round trip (buy, then sell everything back) may lose 2x the owner's slippage, the Sato fee on the buy (the simulated sell pays none) and this margin for pool fees and spread. */
export const ROUND_TRIP_MARGIN_BPS = 300;
/** How far below min_out Kyber's own rounding can put the minimum in the calldata when the fee is on the output (measured: 2; one unit of margin). */
const FEE_OUT_ROUNDING_UNITS = 3n;
/** A buy that delivers this much less than the swap's own reported output took a fee on transfer. */
export const TRANSFER_FEE_TOLERANCE_BPS = 10;

// The router entry point the kit decodes (src/swap/kyber-abi.js; the signer reads it too).
export { KYBER_ROUTER_ABI, KYBER_SWAP_SELECTOR };
/** The router's own event for a completed swap (MetaAggregationRouterV2; read on a live Base swap, 2026-10-09). */
const KYBER_SWAPPED_EVENT = [
  {
    type: "event",
    name: "Swapped",
    inputs: [
      { name: "sender", type: "address", indexed: false },
      { name: "srcToken", type: "address", indexed: false },
      { name: "dstToken", type: "address", indexed: false },
      { name: "dstReceiver", type: "address", indexed: false },
      { name: "spentAmount", type: "uint256", indexed: false },
      { name: "returnAmount", type: "uint256", indexed: false },
    ],
  },
];
/** KyberSwap's executor on Base: the only `callTarget` accepted (seen on every live build). */
export const KYBER_EXECUTOR_BASE = BASE.kyber.executor;
/**
 * desc.flags bits, from the router source (a flag is "set" when `flags & bit != 0`).
 * Kyber's live builds for these pairs carry 0x280 = IN_BPS (0x80) + 0x200; the router itself reads no 0x200 bit.
 */
export const KYBER_FLAGS = Object.freeze({
  PARTIAL_FILL: 0x01n, // the router then checks returnAmount * amount >= minReturnAmount * spent: a weaker floor
  FEE_ON_DST: 0x40n, // the fee is taken from the OUTPUT instead of the input
  FEE_IN_BPS: 0x80n, // feeAmounts are basis points of the amount, not absolute units
});
/** Every bit a build may carry: IN_BPS, plus 0x200 which Kyber sets on every live build and the router does not read. */
const KYBER_ALLOWED_FLAGS = 0x80n | 0x200n;

/** Gas limits for the kit's own simulation: generous for an exact approval and a KyberSwap route. */
const SIM_GAS_APPROVE = 100_000n;
/** The gas limit a swap is first simulated with: the chain's own (src/chains.js, `simulation.swapGas`). */
export const simGasSwap = (chain = DEFAULT_EVM_CHAIN) => evmChain(chain).simulation.swapGas;
/** The most gas a swap is simulated with, and the most the kit's own limit comes to (`simulation.swapGasMax`); a node's estimate can be higher. */
export const maxGasSwap = (chain = DEFAULT_EVM_CHAIN) => evmChain(chain).simulation.swapGasMax;
/** Gas for an approve(router, 0) sent right after our own transactions (no estimate from a possibly stale node). */
const RESET_GAS = 100_000n;
/** The reset's limit on a chain whose gas includes an L1 data cost, when the node will not estimate it (the reset must still go out). */
const RESET_GAS_L1_FALLBACK = 500_000n;

/** The swap's gas limit from our own simulation: what it used, plus half again and a fixed margin, within the chain's cap. */
export function swapGasLimit(plan) {
  const chain = chainKeyOf(plan);
  const cap = maxGasSwap(chain);
  const used = plan?.simulation?.gas_used;
  const last = Array.isArray(used) && used.length ? used[used.length - 1] : null;
  const g = last !== null && /^\d+$/.test(String(last)) ? BigInt(last) : 0n;
  if (g <= 0n) return simGasSwap(chain);
  const limit = (g * 3n) / 2n + 50_000n;
  const least = provenGas({ chain, used: g, ranWith: plan.simulation.gas_limit });
  if (least > simGasSwap(chain) && limit < least) return least;
  return limit > cap ? cap : limit;
}

/**
 * The least gas a swap should be signed with, from the simulation that passed. When the first simulation passed, that is the limit it ran with. When only the second,
 * larger one did, the first limit is known to be too low, and what the simulation says was used leaves out the gas the chain gives back
 * at the end (at most a fifth of the whole), which the limit has to cover while the swap runs: so a quarter is added, and a little more.
 */
function provenGas({ chain, used, ranWith }) {
  const first = simGasSwap(chain);
  if (used <= first && !(typeof ranWith === "bigint" && ranWith > first)) return first;
  const gas = ((used > first ? used : first) * 5n) / 4n + 50_000n;
  return gas > maxGasSwap(chain) ? maxGasSwap(chain) : gas;
}

/**
 * What the wallet can pay for right now, and the least gas this swap may be signed with (`provenGas`). The limit wanted can be higher
 * (half again what the simulation used). A wallet short of the difference must not pay for an approval and then have its swap refused, so
 * the limit comes down to what the balance covers, and never under `least`. Null when the balance or the fee cannot be read: then
 * nothing changes.
 */
async function gasCover(plan, c) {
  const chain = chainKeyOf(plan);
  const want = swapGasLimit(plan);
  const used = (plan.simulation?.gas_used ?? []).map((g) => (/^\d+$/.test(String(g)) ? BigInt(g) : 0n));
  const enough = provenGas({ chain, used: used.at(-1) ?? 0n, ranWith: plan.simulation?.gas_limit });
  const least = want < enough ? want : enough;
  try {
    const f = await c.pub.estimateFeesPerGas();
    const fee = f?.maxFeePerGas ?? f?.gasPrice;
    const has = await c.pub.getBalance({ address: plan.taker });
    if (typeof fee !== "bigint" || fee <= 0n || typeof has !== "bigint") return null;
    return { want, least, fee, left: has - BigInt(plan.tx.value ?? 0n), approvals: used.slice(0, -1).reduce((a, b) => a + b, 0n) };
  } catch {
    return null;
  }
}

/** Before an approval is signed: the wallet must be able to pay for it and for the swap after it, with an eighth to spare for a rising fee. */
async function assertSwapCovered(plan, c) {
  const cover = await gasCover(plan, c);
  if (!cover) return;
  const need = ((cover.approvals + cover.least) * cover.fee * 9n) / 8n;
  if (cover.left >= need) return;
  const { native, label } = evmChain(chainKeyOf(plan));
  throw new Refused([refusal(`not_enough_${native.symbol.toLowerCase()}`, `the wallet does not hold enough ${native.symbol} on ${label} for the network fees of this swap and its approval (up to ${unitsToDecimal(need, native.decimals)} ${native.symbol}); add a little ${native.symbol} on ${label} and try again (nothing was signed)`, need.toString(), cover.left.toString())]);
}

/** The gas limit to sign the swap with: the one wanted, or what the balance covers with an eighth to spare for a rising fee. */
async function signedSwapGas(plan, c) {
  const cover = await gasCover(plan, c);
  if (!cover) return swapGasLimit(plan);
  const can = (cover.left * 8n) / (cover.fee * 9n);
  if (can >= cover.want) return cover.want;
  return can > cover.least ? can : cover.least;
}

/**
 * The most the swap transaction's network fee can come to: the gas limit it would be signed with times the network's current maximum
 * fee, in the chain's coin and in USD (src/gas.js). Read from the client this plan already used; with none, unknown.
 */
async function swapFeeEstimate({ chain, sim, c, deps, tx }) {
  let fee = null;
  try {
    const f = await c.pub.estimateFeesPerGas();
    fee = f?.maxFeePerGas ?? f?.gasPrice ?? null;
  } catch {
    // unknown
  }
  return gasEstimate({ chain, gas: swapGasLimit({ chain, simulation: sim }), maxFeePerGas: fee, c: c ?? {}, tx }, deps);
}

/**
 * The gas limit a transaction is signed with on a chain whose gas includes more than the simulation shows (Arbitrum: the cost of
 * posting the data to Ethereum). There it is max(`floor`, eth_estimateGas for this exact transaction): the simulation-based
 * limit can be short, the node's own estimate covers the L1 part. A node that will not estimate it (tried a few times: a
 * load-balanced node right after our approval can still answer from before it) is a refusal, and nothing is signed. On any other
 * chain the floor is returned unchanged, and nothing is asked of the node. `unsigned`: how the refusal says what was not signed, for a
 * run that had already signed its approval.
 */
export async function exactGasLimit(c, chain, tx, floor, { deps = {}, what = "transaction", unsigned = "nothing was signed" } = {}) {
  const spec = evmChain(chain);
  if (!spec.simulation.exactGasEstimate) return floor;
  const wait = deps.estimateRetryMs ?? 700;
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const est = BigInt(await c.pub.estimateGas({ account: c.account, to: tx.to, data: tx.data, ...(tx.value ? { value: BigInt(tx.value) } : {}) }));
      // An estimate is a node's word: one above the chain's ceiling is refused, not signed (a hostile node could otherwise name any limit).
      if (est > spec.simulation.maxGas) {
        throw new Refused([refusal("gas_estimate_too_high", `the node estimates ${est} gas for this ${what} on ${spec.label}, above the ${spec.simulation.maxGas} this kit ever signs a transaction with; ${unsigned}`, spec.simulation.maxGas.toString(), est.toString())]);
      }
      return est > floor ? est : floor;
    } catch (err) {
      if (err instanceof Refused) throw err; // the ceiling is final: asking again would not change it
      last = err;
      if (attempt < 2) await new Promise((r) => setTimeout(r, wait));
    }
  }
  throw new Refused([refusal("gas_estimate_failed", `the node would not estimate the gas for this ${what} on ${spec.label} (${errText(last).slice(0, 160)}); the gas there includes the cost of posting the data to Ethereum, which the kit's simulation cannot see, so ${unsigned}`)]);
}

/** How long Sato's signature, and a verified plan, stay usable. Prices move; the plan is rebuilt after this. */
export const MAX_AGE_MS = 120_000;
const MAX_FUTURE_SKEW_MS = 60_000;

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const TRANSFER_SINGLE_TOPIC = "0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62";
const TRANSFER_BATCH_TOPIC = "0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb";

/**
 * The USD value of the swap, from the caller's independent price check. Required: without it a library
 * caller could fall back to the value the simulation shows, which a hostile response could shape.
 */
function requireUsdNotional(v, what) {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
    throw new Error(`usdNotional is required for ${what}: the swap's USD value from an independent price check, as a positive number (got ${v === undefined ? "nothing" : String(v)})`);
  }
  return v;
}

const lc = (s) => String(s).toLowerCase();
const same = (a, b) => typeof a === "string" && typeof b === "string" && lc(a) === lc(b);
const explorer = (chain, hash) => explorerTx(chain, hash);
const refusal = (rule, message, limit = null, observed = null) => ({ rule, limit, observed, message });

// ---------------------------------------------------------------- amounts

/** A plain positive decimal with at most `decimals` places, as base units. Never rounded. */
export function decimalToUnits(amount, decimals, label = "amount") {
  const s = String(amount);
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m || (m[2] ?? "").length > decimals) {
    throw new Error(`not a ${label}: "${amount}" (a plain number with at most ${decimals} decimals, like 0.25)`);
  }
  const units = BigInt(m[1]) * 10n ** BigInt(decimals) + BigInt((m[2] ?? "").padEnd(decimals, "0"));
  if (units <= 0n) throw new Error(`not a positive ${label}: "${amount}"`);
  return units;
}

/** Base units back to a plain decimal string (no trailing zeros). */
export function unitsToDecimal(units, decimals) {
  const u = BigInt(units);
  const base = 10n ** BigInt(decimals);
  const whole = u / base;
  const frac = (u % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/** A non-negative integer from a decimal string, a 0x hex string, a number or a bigint; null if it is none of those. */
function uintOf(v) {
  if (typeof v === "bigint") return v >= 0n ? v : null;
  if (typeof v === "number") return Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null;
  if (typeof v === "string" && /^\d+$/.test(v)) return BigInt(v);
  if (typeof v === "string" && /^0x[0-9a-fA-F]+$/.test(v)) return BigInt(v);
  return null;
}

// ---------------------------------------------------------------- tokens and intent

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const MAX_DECIMALS = 36;
const bytes32TextAbi = (name) => [{ type: "function", name, stateMutability: "view", inputs: [], outputs: [{ name: "", type: "bytes32" }] }];

/** Text a token contract returns is untrusted data: one printable line, no control or direction characters, short. */
export function cleanTokenText(value, max = 48) {
  return String(value ?? "")
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

const shortAddress = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const majorByAddress = (chain, a) => Object.values(tokensOf(chain)).find((t) => same(t.address, a)) ?? null;
/** A major asset of `chain` from its symbol or its address, with no chain read; null if it is neither. */
function majorOf(input, chain = DEFAULT_EVM_CHAIN) {
  const raw = String(input ?? "").trim();
  const tokens = tokensOf(chain);
  if (Object.hasOwn(tokens, raw.toUpperCase())) return tokens[raw.toUpperCase()];
  if (!isAddress(raw, { strict: false })) return null;
  // Polygon: POL's token-style address is the native coin itself (src/chains.js `nativeTokenAlias`).
  const spec = evmChain(chain);
  if (spec.nativeTokenAlias && same(spec.nativeTokenAlias, raw)) return tokens[spec.native.symbol];
  return majorByAddress(chain, raw);
}
/** "USDC, ETH or WETH": the major assets of a chain, for a sentence. */
const majorSymbols = (chain) => [...Object.keys(evmChain(chain).stables), evmChain(chain).native.symbol, evmChain(chain).wrappedNative.symbol];
/** "USDC, ETH, WETH": the same symbols as a list, for "<list> or a token's 0x contract address". */
const majorList = (chain) => majorSymbols(chain).join(", ");

const unreadable = (message, observed = null) => new Refused([refusal("token_unreadable", message, null, observed)]);

async function readText(pub, address, name) {
  try {
    const v = await pub.readContract({ address, abi: erc20Abi, functionName: name });
    if (typeof v === "string") return v;
  } catch {
    /* some old tokens (MKR, SAI) return bytes32: try that next */
  }
  try {
    const v = await pub.readContract({ address, abi: bytes32TextAbi(name), functionName: name });
    if (typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v)) return Buffer.from(v.slice(2), "hex").toString("utf8").replace(/\0+$/g, "");
  } catch {
    /* unreadable: the caller falls back */
  }
  return null;
}

/**
 * A token on an EVM chain (Base unless `deps.chain` says otherwise) from its symbol (USDC, ETH, WETH) or its 0x contract
 * address. The major assets are known without a chain read. Any other token has its decimals, symbol
 * and name READ FROM THE CHAIN here, never taken from a resolver or from Sato Hub: no code at the
 * address, or decimals that cannot be read, refuses the token (rule token_unreadable). The symbol
 * and name are the contract's own words, cleaned of control characters, and are display only.
 * Returns { address, symbol, name, decimals, native, major }.
 *
 * deps: { c (a client with .pub) | getClient, chain }
 */
export async function resolveBaseToken(addressOrSymbol, deps = {}) {
  const chain = chainKeyOf(deps);
  const label = evmChain(chain).label;
  const raw = String(addressOrSymbol ?? "").trim();
  const known = majorOf(raw, chain);
  if (known) return { ...known };
  // A pinned wrapped BTC, by name (its own symbol, or BTC where the chain pins one) or by address. Another wrapped-BTC name is a
  // different token here, and BTC where the chain pins two is ambiguous: both refused with what to say instead.
  const byName = wrappedBtcByName(chain, raw);
  if (byName && !byName.pin) throw new Error(wrappedBtcNameRefusal(chain, byName));
  const pin = byName?.pin ?? wrappedBtcById(chain, raw);
  if (pin) return readWrappedBtc(chain, pin, deps);
  const btcWords = wrappedBtcSymbols(chain);
  if (!isAddress(raw, { strict: false })) throw new Error(`"${raw}" is not ${majorList(chain)}${btcWords.length === 1 ? `, BTC (${btcWords[0]})` : btcWords.length ? `, ${btcWords.join(", ")}` : ""} or a token's 0x contract address on ${label}`);
  if (!isAddress(raw)) throw new Error(`"${raw}" is not a valid address: its capital letters do not match the checksum (a typo?)`);
  const address = getAddress(raw);
  if (address === ZERO_ADDRESS) throw new Error("the zero address is not a token");

  const pub = (deps.c ?? deps.getClient?.() ?? clients(undefined, chain)).pub;
  let code;
  try {
    code = await pub.getCode({ address });
  } catch (err) {
    throw unreadable(`the token at ${address} could not be read from ${label} (${errText(err).slice(0, 160)}), so nothing is bought or sold`, address);
  }
  if (!code || code === "0x") throw unreadable(`there is no contract at ${address} on ${label}, so it is not a token this kit can swap`, address);
  let decimals;
  try {
    decimals = await pub.readContract({ address, abi: erc20Abi, functionName: "decimals" });
  } catch (err) {
    throw unreadable(`the contract at ${address} does not report its decimals (${errText(err).slice(0, 120)}), so an amount of it cannot be counted exactly`, address);
  }
  const d = typeof decimals === "bigint" ? Number(decimals) : decimals;
  if (!Number.isInteger(d) || d < 0 || d > MAX_DECIMALS) throw unreadable(`the contract at ${address} reports decimals this kit cannot use (${String(decimals).slice(0, 20)}; it accepts 0 to ${MAX_DECIMALS})`, String(decimals).slice(0, 20));
  const [symbolRaw, nameRaw] = await Promise.all([readText(pub, address, "symbol"), readText(pub, address, "name")]);
  const symbol = cleanTokenText(symbolRaw, 24) || shortAddress(address);
  const name = cleanTokenText(nameRaw, 48) || null;
  return { address, symbol, name, decimals: d, native: false, major: false };
}

/**
 * A pinned wrapped BTC of the chain (src/chains.js `wrappedBtc`), with its decimals READ FROM THE CHAIN and held to the pin: a contract at
 * that address that reports other decimals (or none) is refused (wrapped_btc_decimals_mismatch / token_unreadable), never counted as BTC.
 * Returns a major ({ ..., major: true, wrappedBtc: true, oracle: "BTC" }): priced from BTC/USD, never a fee asset (isFeeAsset).
 */
async function readWrappedBtc(chain, pin, deps) {
  const address = getAddress(pin.address);
  const label = evmChain(chain).label;
  const pub = (deps.c ?? deps.getClient?.() ?? clients(undefined, chain)).pub;
  let decimals;
  try {
    const code = await pub.getCode({ address });
    if (!code || code === "0x") throw new Error("no contract at the pinned address");
    decimals = await pub.readContract({ address, abi: erc20Abi, functionName: "decimals" });
  } catch (err) {
    throw unreadable(`${pin.symbol} at ${address} could not be read from ${label} (${errText(err).slice(0, 160)}), so nothing is bought, sold or sent`, address);
  }
  const d = typeof decimals === "bigint" ? Number(decimals) : decimals;
  if (d !== pin.decimals) {
    throw new Refused([refusal("wrapped_btc_decimals_mismatch", `the contract at ${address} reports ${String(decimals).slice(0, 20)} decimals, but the kit pins ${pin.symbol} on ${label} at ${pin.decimals}; it is not counted as BTC and nothing was signed`, pin.decimals, String(decimals).slice(0, 20))]);
  }
  return { address, symbol: pin.symbol, name: pin.name, decimals: d, native: false, major: true, wrappedBtc: true, oracle: "BTC" };
}

/**
 * How a token is named in the plan, the approval and the ledger. A major is its symbol. EVERY other token carries its short
 * address beside its symbol ("PEPE 0x6982…1933"): a symbol is whatever the contract's creator wrote (it can look like another
 * token's, with homoglyphs or an RTL mark), the address is what the approval is really about.
 */
function labelOf(t) {
  if (t.major) return t.symbol;
  const short = shortAddress(t.address);
  return t.symbol === short ? short : `${t.symbol} ${short}`;
}

/** The intent for two resolved tokens. Throws a plain Error on bad input; nothing is sent anywhere. */
function buildIntent(tokenInRaw, tokenOutRaw, amount, slippageBps, chain = DEFAULT_EVM_CHAIN) {
  const tokenIn = { ...tokenInRaw, major: Boolean(tokenInRaw.major) };
  const tokenOut = { ...tokenOutRaw, major: Boolean(tokenOutRaw.major) };
  const c = evmChain(chain);
  if (same(tokenIn.address, tokenOut.address)) throw new Error("--from and --to are the same token");
  // The coin and its wrapped form are one asset: a swap between them would only cost its fees.
  const wrapped = c.wrappedNative.address;
  if ((tokenIn.native && same(tokenOut.address, wrapped)) || (tokenOut.native && same(tokenIn.address, wrapped))) {
    throw new Error(`${c.native.symbol} and ${c.wrappedNative.symbol} are the same asset on ${c.label}, so there is nothing to swap`);
  }
  const amountIn = decimalToUnits(amount, tokenIn.decimals, `${tokenIn.symbol} amount`);
  // Any figure under 100%: how much is too much is the owner's to say (their own cap is held in run.js and again in the ledger).
  if (!Number.isInteger(slippageBps) || slippageBps < 1 || slippageBps > 9_999) {
    throw new Error(`slippage must be a whole number of basis points from 1 to 9999 (got ${slippageBps})`);
  }
  // Which side is the long-tail token, if any. When both are, the one being bought: it is the one that has to be sellable again.
  const longTail = !tokenOut.major ? "out" : !tokenIn.major ? "in" : null;
  return {
    chain,
    from: labelOf(tokenIn),
    to: labelOf(tokenOut),
    tokenIn,
    tokenOut,
    amount: unitsToDecimal(amountIn, tokenIn.decimals),
    amountIn,
    slippageBps,
    longTail,
    /**
     * Where the Sato Hub fee is usually taken: on the input when buying a long-tail token (and between majors), on the output when selling
     * one or selling the wrapped BTC. An expectation only: the plan states the side the transaction takes it on.
     */
    feeSide: longTail === "in" || (longTail === null && tokenIn.wrappedBtc) ? "out" : "in",
  };
}

/**
 * Validate what the owner asked for, with no chain read: `from` / `to` are USDC, ETH, WETH (or their
 * addresses), or tokens already resolved by resolveBaseToken. A bare token address needs resolveIntent.
 */
export function parseIntent({ from, to, amount, slippageBps, chain = DEFAULT_EVM_CHAIN }) {
  const side = (v, label) => {
    if (v && typeof v === "object" && typeof v.address === "string" && Number.isInteger(v.decimals)) {
      // The pinned wrapped BTC is only taken as resolved by resolveBaseToken (its decimals read from the chain and held to the pin).
      if (isWrappedBtcId(chain, v.address) && !v.wrappedBtc) throw new Error(`${label}: ${wrappedBtcById(chain, v.address).symbol} must be resolved first (resolveBaseToken / resolveIntent)`);
      return v;
    }
    if (wrappedBtcByName(chain, v)) throw new Error(`${label}: a wrapped BTC must be resolved first (resolveBaseToken / resolveIntent): its decimals are read from the chain`);
    const t = majorOf(v, chain);
    if (t) return t;
    if (isAddress(String(v ?? "").trim(), { strict: false })) throw new Error(`${label}: a token address must be resolved first (resolveBaseToken / resolveIntent)`);
    throw new Error(`${label}: "${v}" is not supported on ${evmChain(chain).label} (${majorList(chain)} or a token's 0x contract address)`);
  };
  return buildIntent(side(from, "--from"), side(to, "--to"), amount, slippageBps, chain);
}

/** parseIntent for any token: addresses are resolved (decimals, symbol, name read from the chain) first. The chain is `deps.chain` (default Base). */
export async function resolveIntent({ from, to, amount, slippageBps }, deps = {}) {
  const resolve = async (v, label) => {
    // An already-resolved token passes through, except the pinned wrapped BTC without its flag: it is read again (decimals held to the pin).
    if (v && typeof v === "object" && typeof v.address === "string" && Number.isInteger(v.decimals) && !(isWrappedBtcId(chainKeyOf(deps), v.address) && !v.wrappedBtc)) return v;
    if (v && typeof v === "object" && typeof v.address === "string") v = v.address;
    try {
      return await resolveBaseToken(v, deps);
    } catch (err) {
      if (err instanceof Refused || !(err instanceof Error)) throw err;
      throw new Error(`${label}: ${err.message}`);
    }
  };
  const tokenIn = await resolve(from, "--from");
  const tokenOut = await resolve(to, "--to");
  return buildIntent(tokenIn, tokenOut, amount, slippageBps, chainKeyOf(deps));
}

// ---------------------------------------------------------------- plan

function takerOf(deps, getClient) {
  const t = deps.taker ?? getClient().account.address;
  if (!isAddress(t, { strict: false })) throw new Error(`not a ${evmChain(chainKeyOf(deps)).label} address: ${t}`);
  return getAddress(t);
}

/**
 * Ask Sato Hub for an unsigned swap transaction. WRITES A PUBLIC RECORD there
 * (see the top of this file). Returns the signed response untouched, plus the
 * validated intent; nothing is trusted yet: pass both to verifyBaseSwapPlan.
 *
 * deps: { taker, usdNotional, callTool, c, chain }  (chain: the registry key, default Base)
 */
export async function planBaseSwap({ from, to, amount, slippageBps }, deps = {}) {
  const chain = chainKeyOf(deps);
  let client;
  const getClient = () => (client ??= deps.c ?? clients(undefined, chain));
  // A token address is read from the chain here (decimals, symbol, name); Sato Hub is not asked yet.
  const intent = await resolveIntent({ from, to, amount, slippageBps }, { ...deps, chain, getClient });
  intent.taker = takerOf(deps, getClient);
  // The USD value the caller already knows. For a sale of the chain's stablecoin it is the amount itself (the real
  // stablecoin contract, by address: a token that calls itself USDC is not one).
  const stableIn = stableByAddress(chain, intent.tokenIn.address);
  const known = stableIn ? unitsToUsd(intent.amountIn, stableIn.decimals) : deps.usdNotional;
  intent.usd_hint = Number.isFinite(known) && known > 0 ? known : null;
  const referrer = typeof deps.referrer === "string" && deps.referrer ? deps.referrer : null;

  const args = {
    mode: "build-tx",
    chain_in: evmChain(chain).hubName,
    chain_out: evmChain(chain).hubName,
    token_in: intent.tokenIn.address,
    token_out: intent.tokenOut.address,
    amount_in: intent.amountIn.toString(),
    taker: intent.taker,
    slippage_bps: intent.slippageBps,
    // Ask Sato Hub for KyberSwap only: it is the one router this kit decodes. Sato Hub then never
    // answers with another venue, and says so by name if KyberSwap cannot quote. (A Sato Hub that
    // predates the pin ignores the field; the venue check below still refuses anything else.)
    venue: VENUE,
    response_format: "json",
    ...(intent.usd_hint !== null ? { usd_notional: intent.usd_hint } : {}),
    // The referral address (v0.3.1), only when the owner has one. It never changes the trade, the fee or where the fee goes.
    ...(referrer ? { referrer } : {}),
    // No `recipient`: Sato only gate-checks it and no venue honours it. The output goes to the taker.
  };
  intent.referrer = referrer;
  const call = deps.callTool ?? satoCallTool;
  const r = await call("onchain_agent_swap", args);
  let response = r.structured;
  if (!response && r.text) {
    try {
      response = JSON.parse(r.text);
    } catch {
      response = null;
    }
  }
  // Sato Hub refused the referral address: say so in plain words and stop (nothing signed); the owner decides what to do.
  const badReferrer = referrer ? referrerRefusalMessage(response, r) : null;
  if (badReferrer) throw new Refused([refusal("referrer_invalid", badReferrer)]);
  // Sato Hub's launch pause comes first: no venue, no transaction, a reason the owner should read.
  const paused = satoPausedMessage(response, "swap");
  if (paused) throw new Refused([refusal("sato_paused", paused)]);
  if (r.isError || !response || typeof response !== "object") {
    throw new Error(`Sato Hub did not return a swap quote${r.text ? `: ${String(r.text).slice(0, 300)}` : ""}`);
  }
  return { response, intent };
}

// ---------------------------------------------------------------- verify: signature + static checks

/** What went wrong with a signature, for the owner, by the check's own code (src/hub-signature.js). */
const SIGNATURE_WHY = Object.freeze({
  missing_signature: "it carries no signature",
  unknown_kid: "it is signed with a key this kit does not know",
  bad_signature: "the signature does not match it",
  jwks_unavailable: "Sato Hub's published signing key could not be read",
});

/**
 * Did Sato Hub sign this answer, and just now? Returns { kid, signed_at, verified, findings }.
 *
 * A signature that is missing, cannot be checked or does not match is a warning (`signature_unverified`), never a refusal: the signature
 * says who built the transaction, and the kit checks the transaction itself. An answer whose date is too old, or in the future, is still
 * refused (`signature_stale`), signed or not: its price is not today's, and the caller asks again. An answer with neither a signature
 * nor a date goes ahead with the warning: its age is not known, and the kit's own simulation and the minimum are what hold its price.
 *
 * One thing about the signature is a refusal, whatever the owner chose for warnings: a key Sato Hub has said is revoked
 * (`signing_key_revoked`). Someone else may hold that key, so the answer may be theirs.
 *
 * deps: { verifySignature, maxAgeMs }. `what`: "swap" | "bridge".
 */
export async function checkSignature(response, deps = {}, now = Date.now(), what = "swap") {
  const sig = response?.meta?.signature;
  const maxAge = deps.maxAgeMs ?? MAX_AGE_MS;
  const stale = (message = "the response was not signed within the last two minutes; ask again") =>
    new Refused([refusal("signature_stale", message, `${maxAge / 1000}s`, sig?.signed_at ?? null)]);
  let why = null;
  if (!sig || typeof sig !== "object") why = SIGNATURE_WHY.missing_signature;
  else {
    try {
      const outcome = await (deps.verifySignature ?? verifyHubSignature)(response);
      if (outcome !== true && outcome?.ok !== true) why = `${SIGNATURE_WHY.bad_signature}${outcome?.why ? ` (${clean(outcome.why, 120)})` : ""}`;
    } catch (err) {
      if (err?.code === "stale") throw stale();
      if (err?.code === "future") throw stale("the response is dated in the future; check this machine's clock, then ask again");
      if (err?.code === "key_revoked") {
        throw new Refused([refusal("signing_key_revoked", `this answer was signed with a key Sato Hub no longer uses, so it may not come from Sato Hub. Nothing was signed. Please update Sato Agent to the latest version, then send this same ${what} again. If you already have it, try again later.`)]);
      }
      if (err instanceof Refused && !err.refusals.every((r) => r.rule === "signature_unverified")) throw err;
      why = SIGNATURE_WHY[err?.code] ?? `the check did not finish (${clean(errText(err), 120)})`;
    }
  }
  const signedAt = Date.parse(sig?.signed_at);
  const dated = Number.isFinite(signedAt);
  if (dated ? now - signedAt > maxAge || signedAt - now > MAX_FUTURE_SKEW_MS : why === null) throw stale();
  return { kid: sig?.kid ?? null, signed_at: sig?.signed_at ?? null, verified: why === null, findings: why === null ? [] : [signatureFinding(why, what)] };
}

// ---------------------------------------------------------------- the fee, as the transaction takes it

/**
 * A fee in units as a rate, in whole basis points, rounded up. Units round, so a fee within two of the smallest units of a rate Sato Hub
 * states or publishes (`rates`) is that rate, not a hair more. On an amount so small that two units are over 1% of it, nothing is excused.
 */
export function feeUnitsToBps(units, base, rates = []) {
  if (units <= 0n) return 0;
  if (base <= 0n) return null;
  if (base >= 200n) {
    for (const rate of rates) {
      if (!Number.isInteger(rate) || rate <= 0) continue;
      const gap = units - (base * BigInt(rate)) / 10_000n;
      if (gap >= -2n && gap <= 2n) return rate;
    }
  }
  return Number((units * 10_000n + base - 1n) / base);
}

/** The fee's payments added up per address, the zero ones left out. */
function feePayments(receivers, amounts) {
  const paid = new Map();
  receivers.forEach((r, i) => amounts[i] > 0n && paid.set(getAddress(r), (paid.get(getAddress(r)) ?? 0n) + amounts[i]));
  return [...paid].map(([receiver, amount]) => ({ receiver, amount }));
}

/** The receivers of a fee that are not Sato Hub's address. */
const strangersIn = (payments) => payments.filter((p) => !same(p.receiver, SATO_FEE_RECIPIENT)).map((p) => p.receiver);

/** What the fee comes to, in whole bps of the amount it is taken from: of the amount sold, or of everything bought (what arrived, and the fee). */
function feeBpsTaken({ fee, intent, sim, rates }) {
  if (fee.inBps || fee.total === 0n) return Number(fee.total);
  return feeUnitsToBps(fee.total, fee.side === "in" ? intent.amountIn : sim.out_delta + fee.total, rates);
}

const objectOf = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : null);
/** Sato Hub's own words for why it waived or lowered its fee: the sentence, else the short reason. */
const feeWhy = (v) => [v.detail, v.reason].filter((s) => typeof s === "string" && s.trim()).map((s) => `: ${clean(s, 200).replace(/[.!]+$/, "")}`)[0] ?? "";

/**
 * What the owner is told about Sato Hub's fee on one answer. `bps` is what the transaction takes, read from it; the answer is only what
 * Sato Hub said. A fee it says it waived (`sato_fee_waived`) or lowered (`sato_fee_reduced`) is one info line, not a missing or a short
 * fee. Said waived and taken all the same is a fee above the one stated, like any other.
 */
export function satoFeeFindings({ response, bps, tier, what = "swap" }) {
  const waived = objectOf(response.sato_fee_waived);
  const reduced = objectOf(response.sato_fee_reduced);
  if (waived && bps === 0) return [finding("fee_waived", "info", `Sato Hub takes no fee on this ${what}${feeWhy(waived)}.`)];
  const found = feeFindings({
    bps,
    disclosedBps: waived ? 0 : response.sato_fee_bps,
    tier,
    disclosedTier: response.sato_fee_tier,
    what,
    tellMissingDisclosure: !waived && !reduced,
  });
  if (!waived && !reduced) return found;
  const short = found.some((f) => f.code === "fee_below_tier");
  const rest = found.filter((f) => f.code !== "fee_below_tier");
  return reduced && !waived && short && rest.length === 0 ? [finding("fee_reduced", "info", `The Sato Hub fee on this ${what} is lowered to ${feePercent(bps)}${feeWhy(reduced)}.`)] : rest;
}

/**
 * Sato Hub's gate as the owner's own check gate may read it. An answer that could not be shown to be Sato Hub's cannot clear a check
 * the owner asked for: anything but `no` in it counts as "the check can't say", which the owner has already chosen what to do about.
 */
export function signedGate(gate, verified) {
  const view = gateView(gate);
  return view && !verified && view.verdict !== "no" ? { verdict: "unknown", targets: [] } : view;
}

// ---------------------------------------------------------------- an answer with nothing to sign

const EMPTY = new Set([undefined, null, "", "0x"]);

/**
 * The one refusal for an answer that carries no transaction, or null when it carries one. Looked at before the answer is compared with
 * what was asked: an answer with no route names no venue, contract or amount, and a line for each of those would hide the reason.
 * `tx_withheld` when Sato Hub held the transaction back, else `no_transaction`. `what`: "swap" | "bridge".
 */
export function noTransaction(response, what = "swap") {
  const tx = objectOf(response.tx);
  if (tx && !response.unavailable && !(EMPTY.has(tx.to) && EMPTY.has(tx.data))) return null;
  const warned = Array.isArray(response.warnings) ? response.warnings.map((w) => w?.message) : [];
  const why = [response.withheld?.reason, response.unavailable, ...warned].filter((s) => typeof s === "string").map((s) => clean(s, 300)).find(Boolean);
  const said = why ? `: ${/[.!?\u2026]$/.test(why) ? why : `${why}.`}` : ".";
  return refusal(response.withheld ? "tx_withheld" : "no_transaction", `Sato Hub had no transaction for this ${what}${said}`, null, response.withheld?.rule ?? null);
}

/**
 * Sato Hub's own warnings as findings. The ones about ITS simulation are only ever a note: the kit runs its own on the exact
 * transaction, and that one decides.
 */
export const hubNotes = (response, opts) => hubFindings(response.warnings, opts).map((f) => (f.code.startsWith("simulation_") ? { ...f, severity: "info" } : f));

/** Everything about the response that can be checked without the network. Returns the facts the plan keeps. */
function staticChecks(response, intent) {
  const out = [];
  const tx = response.tx;
  const chain = chainKeyOf(intent);
  const ch = evmChain(chain);
  const router = routerOf(chain);

  if (response.mode !== "build-tx") out.push(refusal("response_mismatch", "the response is not a build-tx answer", "build-tx", response.mode ?? null));
  if (!same(response.token_in, intent.tokenIn.address)) out.push(refusal("response_mismatch", "the response is about a different input token than the one asked for", intent.tokenIn.address, response.token_in ?? null));
  if (!same(response.token_out, intent.tokenOut.address)) out.push(refusal("response_mismatch", "the response is about a different output token than the one asked for", intent.tokenOut.address, response.token_out ?? null));
  if (String(response.amount_in) !== intent.amountIn.toString()) out.push(refusal("response_mismatch", "the response is about a different amount than the one asked for", intent.amountIn.toString(), response.amount_in ?? null));
  // Sato Hub names the chain by its display name ("Base", "BNB Chain"); the kit's key ("bnb") is accepted too. Nothing else is.
  if (typeof response.chain !== "string" || ![chain, lc(ch.hubName)].includes(lc(response.chain))) out.push(refusal(`chain_not_${chain}`, `the response is not for ${ch.label}`, chain, response.chain ?? null));

  // (b) the venue and the contract the transaction goes to
  if (response.venue !== VENUE) out.push(refusal("router_not_pinned", `only ${VENUE} is accepted as the venue`, VENUE, response.venue ?? null));
  if (!same(tx.to, router)) out.push(refusal("router_not_pinned", "the transaction does not go to the pinned KyberSwap router", router, tx.to ?? null));
  if (tx.approval_target != null && !same(tx.approval_target, router)) out.push(refusal("router_not_pinned", "Sato Hub names a different contract to approve than the pinned router", router, tx.approval_target));
  // (c)
  if (Number(tx.chain_id) !== ch.chainId) out.push(refusal(`chain_not_${chain}`, `the transaction is not for ${ch.label} (chain id ${ch.chainId})`, ch.chainId, tx.chain_id ?? null));
  // (d)
  const value = tx.value == null ? 0n : uintOf(tx.value);
  const wantValue = intent.tokenIn.native ? intent.amountIn : 0n;
  if (value === null || value !== wantValue) out.push(refusal("value_mismatch", intent.tokenIn.native ? `the ${ch.native.symbol} sent with the transaction must equal the amount sold` : `an ERC-20 sale must send no ${ch.native.symbol}`, wantValue.toString(), tx.value ?? null));
  if (typeof tx.data !== "string" || !/^0x([0-9a-fA-F]{2}){4,}$/.test(tx.data)) out.push(refusal("response_mismatch", "the transaction has no calldata", null, null));

  // (e) Sato Hub's own simulation decides nothing here, whatever it says: the kit's simulation of this exact transaction
  // (simulateAndCheck) always runs before anything is signed, and it is the one that measures what moves.
  // Withheld means "do not sign this", with or without a transaction beside it.
  if (response.withheld) out.push(refusal("tx_withheld", `Sato Hub withheld this transaction${response.withheld.reason ? `: ${String(response.withheld.reason).slice(0, 300)}` : ""}`, null, response.withheld.rule ?? null));

  // (f) min_out is ours: the quote, less the owner's slippage
  const quoted = uintOf(response.amount_out);
  let minOut = null;
  if (quoted === null || quoted <= 0n) out.push(refusal("min_out_invalid", "the quoted output is missing or zero", null, response.amount_out ?? null));
  else {
    minOut = (quoted * BigInt(10_000 - intent.slippageBps)) / 10_000n;
    if (minOut <= 0n) out.push(refusal("min_out_invalid", "the minimum output works out to zero", null, quoted.toString()));
  }

  // (g) the router calldata: what the contract itself will do, decoded, not what the response says it does. The fee is read here too.
  let calldata = null;
  if (typeof tx.data === "string" && /^0x([0-9a-fA-F]{2}){4,}$/.test(tx.data)) {
    const checked = checkRouterCalldata(tx.data, { intent, minOut: minOut !== null && minOut > 0n ? minOut : null });
    out.push(...checked.refusals);
    calldata = checked.facts;
  }
  const feeSideDisclosed = response.sato_fee_side === "in" || response.sato_fee_side === "out";
  return { refusals: out, facts: { value: value ?? 0n, quoted, minOut, calldata, feeSideDisclosed, market: marketOf(response) } };
}

/**
 * The route's own market figures, if Sato Hub's answer carries them: Kyber's route summary has amountInUsd,
 * amountOutUsd and (on some chains) priceImpact. Passed through for display; nothing is enforced here. Never
 * invented: a field that is absent or not a finite number is null (unknown is not zero), and the gap between the two
 * USD figures is only computed when both are there. (Kyber's route summary on Base carries no priceImpact; the USD gap
 * includes the pool fees, Sato's fee and gas, so it is a value gap, not a pure price impact.)
 */
export function marketOf(response) {
  const num = (v) => {
    const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
    return typeof n === "number" && Number.isFinite(n) ? n : null;
  };
  // Sato Hub's real shape (app lib/route/adapters/types.ts QuotePriceImpact), at the top of its answer:
  //   price_impact: { reported_bps, usd_value_gap_bps, amount_in_usd, amount_out_usd, source }
  // reported_bps is the venue's own price-impact figure (null for KyberSwap); usd_value_gap_bps is the gap between the
  // venue's USD valuations of the input and the output, in basis points (fees included). Both are null when unknown.
  const pi = response?.price_impact && typeof response.price_impact === "object" && !Array.isArray(response.price_impact) ? response.price_impact : null;
  const bpsToPct = (v) => (num(v) === null ? null : Math.round(num(v) * 100) / 10_000);
  // Older shapes stay as fallbacks (a flat answer, or the route summary carried through).
  const homes = [pi, response, response?.route_summary, response?.routeSummary, response?.route, response?.quote, response?.market].filter((h) => h && typeof h === "object");
  const pick = (...keys) => {
    for (const h of homes) for (const k of keys) if (num(h[k]) !== null) return num(h[k]);
    return null;
  };
  const priceImpactPct = pi && num(pi.reported_bps) !== null ? bpsToPct(pi.reported_bps) : pick("price_impact_pct", "price_impact", "priceImpact");
  const amountInUsd = pick("amount_in_usd", "amountInUsd");
  const amountOutUsd = pick("amount_out_usd", "amountOutUsd");
  const reportedGap = pi && num(pi.usd_value_gap_bps) !== null ? bpsToPct(pi.usd_value_gap_bps) : null;
  const computedGap = amountInUsd !== null && amountOutUsd !== null && amountInUsd > 0 ? Math.round(((amountInUsd - amountOutUsd) / amountInUsd) * 10_000) / 100 : null;
  const gap = reportedGap ?? computedGap;
  if (priceImpactPct === null && gap === null && amountInUsd === null && amountOutUsd === null) return null;
  return { price_impact_pct: priceImpactPct, amount_in_usd: amountInUsd, amount_out_usd: amountOutUsd, value_gap_pct: gap, source: "Sato Hub's answer (the KyberSwap route summary)" };
}

/**
 * The smallest minReturnAmount the kit accepts in the calldata for a given min_out. Kyber builds from its own
 * re-quote of the route, which is one base unit below the route quote in every live build we recorded, and then
 * floors; so its floor is min_out or min_out - 1. The kit's min_out is floor(quote * (10000 - slippage) / 10000);
 * a calldata floor below min_out - 1 is not Kyber rounding, it is a weaker minimum than the owner's slippage allows.
 *
 * With the fee on the OUTPUT (selling a long-tail token) Kyber's re-quote is two units below the route quote, not one
 * (it rounds the fee as well): 18 of 18 live builds on 2026-10-09, in USDC and in ETH, at 1 to 500 bps of slippage.
 * The quote itself is the amount AFTER the fee, and the router checks its minimum against the amount after the fee too,
 * so min_out needs no adjustment for the fee, only that wider rounding allowance (3 units of USDC or ETH).
 */
export function requiredCalldataMin(minOut, tolerance = 1n) {
  const r = minOut - tolerance;
  return r > 1n ? r : 1n;
}

/**
 * Decode the transaction data sent to the pinned router and check the fields the router acts on.
 * Returns { refusals, facts }. Anything this kit cannot decode, or that does not re-encode to the
 * same bytes (so the decoder and the contract could read it differently), is refused whole.
 *
 * `facts.fee` is the fee the router will take: { side: "in" | "out", inBps, payments: [{ receiver, amount }], total }, in basis points of
 * that side when `inBps`, else in that token's units. Read here, judged by the caller (feeFindings): a fee alone refuses nothing.
 * `sellBack`: the kit's own simulated sale, which must carry no fee.
 */
export function checkRouterCalldata(data, { intent, minOut, sellBack = false }) {
  const out = [];
  const chain = chainKeyOf(intent);
  const executor = executorOf(chain);
  const unrecognized = (why) => ({ refusals: [refusal("calldata_unrecognized", `the transaction calls the router in a way this kit does not read (${why}), so it will not sign it`, KYBER_SWAP_SELECTOR, String(data).slice(0, 10))], facts: null });
  if (String(data).slice(0, 10).toLowerCase() !== KYBER_SWAP_SELECTOR) return unrecognized("it is not the router's swap function");
  let decoded;
  try {
    decoded = decodeFunctionData({ abi: KYBER_ROUTER_ABI, data });
    const again = encodeFunctionData({ abi: KYBER_ROUTER_ABI, functionName: "swap", args: decoded.args });
    if (lc(again) !== lc(data)) return unrecognized("its encoding is not the standard one");
  } catch {
    return unrecognized("it does not decode");
  }
  const d = decoded.args[0].desc;
  // The contract the router hands the input to. The router does not restrict it, so the kit does:
  // only Kyber's own executor (every live build on 2026-10-09, 66 of 66). A rotated executor is
  // refused until the kit is updated, never followed.
  if (!same(decoded.args[0].callTarget, executor)) out.push(refusal("executor_not_pinned", "the swap hands the tokens to a contract this version does not know, so it was not signed; please update Sato Agent to the latest version, then send this same swap again", executor, decoded.args[0].callTarget));

  if (!same(d.srcToken, intent.tokenIn.address)) out.push(refusal("calldata_mismatch", `the transaction sells a different token than ${intent.tokenIn.symbol}`, intent.tokenIn.address, d.srcToken));
  if (!same(d.dstToken, intent.tokenOut.address)) out.push(refusal("calldata_mismatch", `the transaction buys a different token than ${intent.tokenOut.symbol}`, intent.tokenOut.address, d.dstToken));
  if (d.amount !== intent.amountIn) out.push(refusal("calldata_mismatch", "the transaction sells a different amount than the one asked for", intent.amountIn.toString(), d.amount.toString()));
  if (!same(d.dstReceiver, intent.taker)) out.push(refusal("recipient_not_taker", "the transaction sends the bought tokens to an address that is not the agent's wallet", intent.taker, d.dstReceiver));
  if (d.permit !== "0x") out.push(refusal("calldata_mismatch", "the transaction carries a token permit, which this kit does not allow", "0x", String(d.permit).slice(0, 74)));

  // the minimum the router itself enforces
  const flags = d.flags;
  if (minOut !== null) {
    // Kyber's rounding depends on where the fee is taken, which the calldata itself says.
    const need = requiredCalldataMin(minOut, (flags & KYBER_FLAGS.FEE_ON_DST) !== 0n ? FEE_OUT_ROUNDING_UNITS : 1n);
    if (d.minReturnAmount < need) out.push(refusal("min_out_not_enforced", `the transaction itself would accept less ${intent.tokenOut.symbol} than the minimum, so it would not stop a worse price`, need.toString(), d.minReturnAmount.toString()));
  }
  if ((flags & KYBER_FLAGS.PARTIAL_FILL) !== 0n) out.push(refusal("min_out_not_enforced", "the transaction allows a partial fill, which weakens the router's own minimum", "0", flags.toString()));
  if ((flags & ~(KYBER_ALLOWED_FLAGS | KYBER_FLAGS.FEE_ON_DST | KYBER_FLAGS.PARTIAL_FILL)) !== 0n) out.push(refusal("calldata_mismatch", "the transaction sets router options this kit does not know", `0x${KYBER_ALLOWED_FLAGS.toString(16)}`, `0x${flags.toString(16)}`));

  // the fee, as the router will take it: from the output with FEE_ON_DST, else from the input; in bps, or in units without FEE_IN_BPS
  const receivers = d.feeReceivers.map((a) => getAddress(a));
  const amounts = [...d.feeAmounts];
  const side = (flags & KYBER_FLAGS.FEE_ON_DST) !== 0n ? "out" : "in";
  const inBps = (flags & KYBER_FLAGS.FEE_IN_BPS) !== 0n;
  const payments = receivers.length === amounts.length ? feePayments(receivers, amounts) : [];
  const total = payments.reduce((sum, p) => sum + p.amount, 0n);
  // A list this kit cannot pair up, or a fee that is the whole trade, is not a fee to show.
  if (receivers.length !== amounts.length) out.push(refusal("calldata_mismatch", "the transaction lists its fee in a way this kit cannot read", `${receivers.length} amounts`, `${amounts.length}`));
  else if (inBps ? total >= 10_000n : side === "in" && total >= d.amount && total > 0n) out.push(refusal("calldata_mismatch", "the transaction's fee would take the whole amount", null, `${total}${inBps ? " bps" : ""}`));
  if (sellBack && (total > 0n || side === "out")) out.push(refusal("calldata_mismatch", "the sale carries a fee, and this simulated one must not", "none", payments.map((p) => p.receiver).join(",")));
  return {
    refusals: out,
    facts: { min_return_amount: d.minReturnAmount, flags, dst_receiver: getAddress(d.dstReceiver), fee_receivers: receivers, fee_amounts: amounts, amount: d.amount, fee: { side, inBps, payments, total } },
  };
}

// ---------------------------------------------------------------- verify: the kit's own simulation

/**
 * The eth_simulateV1 parameters for [approve?, swap] from the agent, against the latest block.
 *
 * With `baseFeePerGas` the simulated block carries the real chain's base fee and every call carries a
 * real-looking fee (maxFeePerGas, maxPriorityFeePerGas), so `block.basefee == 0` and `tx.gasprice == 0`
 * cannot tell a pool that this is a simulation. (eth_simulateV1 runs with a zero base fee by default.)
 *
 * Also realistic when the caller has the latest block's facts:
 *   - `prevRandao` (the latest block's mixHash; on Base it is the L1 randomness) goes in the block overrides, so
 *     `block.prevrandao == 0` cannot tell a token that this is a simulation either;
 *   - `blockNumber` / `timestamp` (the latest block's) give the simulated blocks real, later numbers and times:
 *     the first block is the next one, the second LATER_BLOCK[1] on (Base makes a block every 2 s). Gaps of minutes
 *     were tried and dropped: some routes' quotes expire within them (refusing ordinary tokens) and anvil forks reject
 *     them. A sale blocked by a longer time lock is not caught (the README says so).
 *   - `splitAt`: calls from that index on go in a SECOND simulated block (eth_simulateV1 carries state from one
 *     block to the next). The sell-back test uses it: the buy in one block, the approve and the sell in the next, so a
 *     token that refuses to be sold in the block it was bought in (a common honeypot trick) does not fail the test.
 */
/** How far past the block that was read each simulated block sits: the buy in the next block, the sell-back in the one after. */
export const laterBlocks = (chain = DEFAULT_EVM_CHAIN) => {
  const s = evmChain(chain).simulation.blockTimeS;
  return Object.freeze([Object.freeze({ blocks: 1, seconds: s }), Object.freeze({ blocks: 2, seconds: 2 * s })]);
};
/** Base's (a block every 2 s): [{ blocks: 1, seconds: 2 }, { blocks: 2, seconds: 4 }]. */
export const LATER_BLOCK = laterBlocks();

export function buildSimulationRequest({ taker, calls, baseFeePerGas, maxPriorityFeePerGas, legacyGasPrice, prevRandao, blockNumber, timestamp, splitAt, chain = DEFAULT_EVM_CHAIN }) {
  const later = laterBlocks(chain);
  const realistic = typeof baseFeePerGas === "bigint" && baseFeePerGas > 0n;
  const tip = typeof maxPriorityFeePerGas === "bigint" && maxPriorityFeePerGas >= 0n ? maxPriorityFeePerGas : 0n;
  // A chain with a zero base fee (BNB) prices by a plain gas price: the calls carry one, so tx.gasprice is not zero there either.
  const legacy = !realistic && typeof legacyGasPrice === "bigint" && legacyGasPrice > 0n;
  const fees = realistic ? { maxFeePerGas: toHex((baseFeePerGas * 12n) / 10n + tip), maxPriorityFeePerGas: toHex(tip) } : legacy ? { gasPrice: toHex(legacyGasPrice) } : {};
  const randao = typeof prevRandao === "string" && /^0x[0-9a-fA-F]{64}$/.test(prevRandao) && !/^0x0{64}$/.test(prevRandao) ? prevRandao : null;
  // Block number / time overrides only where the chain tolerates them: on a chain with blocks under about a second the node refuses
  // them as out of order (-38020), and the same request with none passes (SPIKES.md section 1).
  const timed = typeof blockNumber === "bigint" && typeof timestamp === "bigint" && evmChain(chain).simulation.timedBlocks;
  const encode = (c) => ({ from: taker, to: c.to, data: c.data, ...(c.value ? { value: toHex(c.value) } : {}), ...(c.gas ? { gas: toHex(c.gas) } : {}), ...fees });
  const overrides = (k) => ({
    ...(realistic ? { baseFeePerGas: toHex(baseFeePerGas) } : {}),
    ...(randao ? { prevRandao: randao } : {}),
    ...(timed ? { number: toHex(blockNumber + BigInt(later[k].blocks)), time: toHex(timestamp + BigInt(later[k].seconds)) } : {}),
  });
  const withOverrides = (k) => (Object.keys(overrides(k)).length ? { blockOverrides: overrides(k) } : {});
  const split = Number.isInteger(splitAt) && splitAt > 0 && splitAt < calls.length ? splitAt : null;
  const groups = split === null ? [calls] : [calls.slice(0, split), calls.slice(split)];
  return [
    {
      blockStateCalls: groups.map((g, i) => ({ ...withOverrides(i), calls: g.map(encode) })),
      traceTransfers: true,
      validation: false,
    },
    // A load-balanced node that moved on between the read and this call rejects number = read+1 as out of order
    // (-38020); defaultSimulate reads again and retries (a block tag of the read block is not accepted by every node).
    "latest",
  ];
}

/** The latest block's facts and a priority fee, read from the node the swap will be sent through. */
async function simulationFees(c, chain = DEFAULT_EVM_CHAIN) {
  const sim = evmChain(chain).simulation;
  const block = await c.pub.getBlock({ blockTag: "latest" });
  const baseFeePerGas = block?.baseFeePerGas;
  const zero = typeof baseFeePerGas === "bigint" && baseFeePerGas === 0n && sim.zeroBaseFee === true;
  // A zero base fee is normal on BNB (legacy gas pricing) and is a broken answer anywhere else; a missing one is always refused.
  if (typeof baseFeePerGas !== "bigint" || (baseFeePerGas <= 0n && !zero)) throw new Error("the latest block has no base fee to simulate with");
  let tip = sim.tipFallbackWei; // Base's usual tip is 0.001 gwei: used if the node cannot say
  let legacyGasPrice;
  if (zero) {
    // The price the network quotes (BNB: 0.05 gwei); the calls then carry it as a plain gas price.
    legacyGasPrice = sim.tipFallbackWei;
    try {
      const g = await c.pub.getGasPrice();
      if (typeof g === "bigint" && g > 0n) legacyGasPrice = g;
    } catch {
      /* keep the fallback */
    }
  } else {
    try {
      const t = await c.pub.estimateMaxPriorityFeePerGas();
      if (typeof t === "bigint" && t >= 0n) tip = t;
    } catch {
      /* keep the fallback */
    }
  }
  return {
    baseFeePerGas,
    maxPriorityFeePerGas: tip,
    ...(legacyGasPrice !== undefined ? { legacyGasPrice } : {}),
    prevRandao: sim.prevRandao ? block.mixHash ?? undefined : undefined,
    blockNumber: typeof block.number === "bigint" && sim.timedBlocks ? block.number : undefined,
    timestamp: typeof block.timestamp === "bigint" && sim.timedBlocks ? block.timestamp : undefined,
  };
}

export async function defaultSimulate({ taker, calls, splitAt, c }) {
  // Up to SIMULATE_TRIES times, each on a fresh read: the node behind a public load balancer may have moved past the
  // block that was read (Base makes one every 2 s), which fails the simulated block numbers as out of order. Some nodes do
  // that to most requests, so after such a failure the last try sends no block number or time and the node counts on from its
  // own latest block, as on every other chain. A last failure is the caller's simulation_unavailable.
  let last;
  let movedOn = false; // any try: with several endpoints, the error of the last one tried can hide it on another
  const chain = c?.chainKey ?? DEFAULT_EVM_CHAIN;
  for (let i = 0; i < SIMULATE_TRIES; i++) {
    try {
      const fees = await simulationFees(c, chain);
      const untimed = i === SIMULATE_TRIES - 1 && movedOn ? { blockNumber: undefined, timestamp: undefined } : {};
      return await c.pub.request({ method: "eth_simulateV1", params: buildSimulationRequest({ taker, calls, splitAt, chain, ...fees, ...untimed }) });
    } catch (err) {
      last = err;
      movedOn ||= outOfOrder(err);
    }
  }
  throw last;
}
const SIMULATE_TRIES = 3;
/** Did the node refuse the simulated block's number or time as not later than its own latest block (-38020, -38021)? */
const outOfOrder = (err) => /must be in order|-3802[01]\b/.test([err?.details, err?.shortMessage, err?.message, err?.code, err?.cause?.code].filter((x) => x !== undefined && x !== null).join(" "));

function revertNote(call) {
  const msg = call?.error?.message ?? call?.error?.data ?? null;
  if (msg) return String(msg).slice(0, 200);
  const rd = call?.returnData;
  // Error(string): 0x08c379a0 + offset + length + text
  if (typeof rd === "string" && rd.startsWith("0x08c379a0") && rd.length >= 138) {
    try {
      const len = Number(BigInt(`0x${rd.slice(74, 138)}`));
      return Buffer.from(rd.slice(138, 138 + len * 2), "hex").toString("utf8").slice(0, 200);
    } catch {
      /* fall through */
    }
  }
  return typeof rd === "string" && rd !== "0x" ? rd.slice(0, 74) : "no reason given";
}

/**
 * The agent's net change per asset from traced Transfer logs. Native ETH appears
 * as Transfer logs from the pseudo-address 0xeeee…eeee. `leaves` lists anything
 * non-fungible (ERC-721 / ERC-1155) that left the agent: those cannot be netted.
 * `received[recipient][asset]` is what each address got, for the fee check.
 */
export function assetDeltas(calls, taker) {
  const me = lc(taker);
  const deltas = new Map();
  const received = new Map();
  const leaves = [];
  const add = (m, k, v) => m.set(k, (m.get(k) ?? 0n) + v);
  const word = (t) => `0x${String(t).slice(-40).toLowerCase()}`;
  for (const call of calls) {
    for (const log of call.logs ?? []) {
      const topics = log.topics ?? [];
      const asset = lc(log.address);
      if (topics[0] === TRANSFER_TOPIC && topics.length === 3) {
        const value = uintOf(log.data) ?? 0n;
        const from = word(topics[1]);
        const to = word(topics[2]);
        if (from === me) add(deltas, asset, -value);
        if (to === me) add(deltas, asset, value);
        if (!received.has(to)) received.set(to, new Map());
        add(received.get(to), asset, value);
      } else if (topics[0] === TRANSFER_TOPIC && topics.length === 4) {
        if (word(topics[1]) === me) leaves.push({ asset, kind: "ERC-721", id: topics[3] });
      } else if (topics[0] === TRANSFER_SINGLE_TOPIC && topics.length === 4 && word(topics[2]) === me) {
        leaves.push({ asset, kind: "ERC-1155" });
      } else if (topics[0] === TRANSFER_BATCH_TOPIC && topics.length === 4 && word(topics[2]) === me) {
        leaves.push({ asset, kind: "ERC-1155" });
      }
    }
  }
  return { deltas, received, leaves };
}

const assetKey = (token) => lc(token.address);

/**
 * Whether the allowance must be set to 0 before the approval: the chain table marks the sold stable as one that only changes an
 * approval from zero (Ethereum's USDT), and a short allowance is still open to the pinned router.
 */
export function needsZeroFirst(chain, token, allowance, amountIn) {
  return !token.native && allowance > 0n && allowance < amountIn && stableByAddress(chain, token.address)?.approveZeroFirst === true;
}

/** The calls the swap itself sends: an exact approval when the allowance is short (after an approval of 0 where the token needs one), then the swap. Each gets a gas limit. */
export function swapCalls({ intent, facts, tx, approvalNeeded, zeroFirst = false }) {
  // Each simulated call gets a gas limit. With real fees in the simulation the node checks the
  // wallet can pay gas x fee, and with no limit it assumes a whole block's gas (about 0.003 ETH
  // on 2026-10-09), which a wallet funded with a little ETH for gas does not hold.
  const calls = [];
  if (approvalNeeded) {
    const approve = (units) => ({ to: intent.tokenIn.address, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [routerOf(chainKeyOf(intent)), units] }), value: 0n, gas: SIM_GAS_APPROVE });
    if (zeroFirst) calls.push(approve(0n));
    calls.push(approve(intent.amountIn));
  }
  calls.push({ to: getAddress(tx.to), data: tx.data, value: facts.value, gas: simGasSwap(chainKeyOf(intent)) });
  return calls;
}

/** The two calls of a sell-back test, in the block after the buy: the exact approval of the token to the router, then the sale. */
export function sellBackCalls({ chain, token, units, data }) {
  const router = routerOf(chain);
  return [
    { to: token.address, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [router, units] }), value: 0n, gas: SIM_GAS_APPROVE },
    { to: router, data, value: 0n, gas: simGasSwap(chain) },
  ];
}

/**
 * Run calls through the kit's own eth_simulateV1 (or the injected one). A swap or a sell-back that fails with its gas nearly all used
 * most likely ran out of it, so the same calls run once more with the most a swap may use, and that answer counts. Starting there
 * instead would ask every wallet to hold the coin for it: the node checks the wallet can pay gas x fee. `gas` is the limit the swap ran with.
 */
async function runSimulation(args) {
  const { intent, calls } = args;
  const got = await simulateOnce(args);
  const first = simGasSwap(chainKeyOf(intent));
  const most = maxGasSwap(chainKeyOf(intent));
  const ranOut = got.some((r, i) => !callOk(r) && calls[i].gas === first && (uintOf(r.gasUsed) ?? 0n) * 4n >= first * 3n);
  if (!ranOut || most <= first) return { got, gas: first };
  try {
    return { got: await simulateOnce({ ...args, calls: calls.map((call) => (call.gas === first ? { ...call, gas: most } : call)) }), gas: most };
  } catch (err) {
    // The wallet cannot fund the second run: say what the first one showed too, as more of the coin may not be all that is missing.
    if (err instanceof Refused && err.refusals[0]?.rule?.startsWith("not_enough_")) {
      const failed = got.find((r) => !callOk(r));
      throw new Refused(err.refusals.map((r, i) => (i === 0 ? { ...r, message: `${r.message}. With ${first} gas the simulation failed: ${revertNote(failed)}` } : r)));
    }
    throw err;
  }
}

/** One simulation. Refuses, never guesses, when it cannot run or be read. */
async function simulateOnce({ intent, calls, splitAt, deps, getClient }) {
  let raw;
  try {
    // `splitAt`: the calls from that index on run in a second simulated block (see buildSimulationRequest). An injected
    // simulate() gets the same flat list and the same hint, and may answer with one block or two.
    raw = await (deps.simulate ?? defaultSimulate)({ taker: intent.taker, calls, ...(splitAt !== undefined ? { splitAt } : {}), c: deps.simulate ? deps.c : getClient() });
  } catch (err) {
    const why = String(err.details || err.shortMessage || err.message);
    if (/insufficient funds/i.test(why)) {
      const ch = evmChain(chainKeyOf(intent));
      const gas = ch.native.symbol;
      throw new Refused([refusal(`not_enough_${gas.toLowerCase()}`, `the wallet does not hold enough ${gas} on ${ch.label} for this swap's gas${intent.tokenIn.native ? ` and the ${gas} being sold` : ""}; add a little ${gas} on ${ch.label} and try again (nothing was signed)`, null, why.slice(0, 160))]);
    }
    throw new Refused([refusal("simulation_unavailable", `this kit's own simulation could not run (${why.slice(0, 200)}); it never signs without one`)]);
  }
  // One entry per simulated block, calls in order across the blocks.
  const blocks = Array.isArray(raw) ? raw : [raw];
  const got = blocks.every((b) => Array.isArray(b?.calls)) ? blocks.flatMap((b) => b.calls) : null;
  if (!Array.isArray(got) || got.length !== calls.length) {
    throw new Refused([refusal("simulation_unavailable", "this kit's own simulation returned an answer it cannot read; it never signs without one")]);
  }
  return got;
}

const callOk = (c) => c.status === "0x1" || c.status === 1 || c.status === "0x01";

/** The router's own Swapped event for this swap (receiver = the agent, the expected output token), or null if it is not exactly one. */
function swappedOf(call, intent) {
  try {
    const events = parseEventLogs({ abi: KYBER_SWAPPED_EVENT, logs: call.logs ?? [], eventName: "Swapped" }).filter(
      (l) => same(l.address, routerOf(chainKeyOf(intent))) && same(l.args.dstReceiver, intent.taker) && same(l.args.dstToken, intent.tokenOut.address),
    );
    return events.length === 1 ? events[0].args : null;
  } catch {
    return null;
  }
}

async function simulateAndCheck({ intent, facts, tx, approvalNeeded, zeroFirst, deps, getClient }) {
  const calls = swapCalls({ intent, facts, tx, approvalNeeded, zeroFirst });
  const { got, gas } = await runSimulation({ intent, calls, deps, getClient });
  for (let i = 0; i < got.length; i++) {
    if (!callOk(got[i])) {
      const note = revertNote(got[i]);
      const swap = i === calls.length - 1;
      throw Object.assign(new Refused([refusal("simulation_failed", `${swap ? "the swap" : "the approval"} would fail: ${note}`, null, got[i].status ?? null)]), { belowMinimum: swap && /return amount/i.test(note) });
    }
  }

  const { deltas, received, leaves } = assetDeltas(got, intent.taker);
  const inKey = assetKey(intent.tokenIn);
  const outKey = assetKey(intent.tokenOut);
  const out = [];
  const inDelta = deltas.get(inKey) ?? 0n;
  const outDelta = deltas.get(outKey) ?? 0n;
  if (-inDelta > intent.amountIn) out.push(refusal("outflow_exceeds_amount_in", `the swap would take more ${intent.tokenIn.symbol} than the amount asked for`, intent.amountIn.toString(), (-inDelta).toString()));
  if (outDelta < facts.minOut) out.push(refusal("output_below_min_out", `the swap would deliver less ${intent.tokenOut.symbol} than the minimum`, facts.minOut.toString(), outDelta.toString()));
  for (const [asset, delta] of deltas) {
    if (asset !== inKey && asset !== outKey && delta < 0n) out.push(refusal("other_token_leaves", `the swap would also take ${asset === lc(NATIVE_PLACEHOLDER) ? evmChain(chainKeyOf(intent)).native.symbol : asset} from the wallet`, "0", delta.toString()));
  }
  for (const l of leaves) out.push(refusal("other_token_leaves", `the swap would move an ${l.kind} token out of the wallet`, null, l.asset));

  // The fee is taken inside the venue call. What each fee address receives, in either token, can't exceed what the calldata gives it.
  // Sato Hub's own address is held to that too when the calldata names no fee for it: then it may receive nothing.
  //   side "in":  at most its bps of the amount sold.
  //   side "out": the router takes the bps of the GROSS output and pays the rest to the agent, so with the agent's net output N, all
  //               fees T and one address's share A (both in bps), it receives at most N * A / (10000 - T). A bought token that keeps
  //               part of every transfer makes N smaller than what the router paid out: then what left the pools is the gross.
  const { fee } = facts.calldata;
  const feeOut = fee.side === "out";
  const swapCall = got[got.length - 1];
  const paidGross = intent.longTail === "out" ? paidOutOf(swapCall, outKey, intent.taker) : null;
  const mostOf = (share) => {
    if (share === 0n || !fee.inBps) return share;
    if (!feeOut) return (intent.amountIn * share + 9_999n) / 10_000n;
    const byNet = (outDelta * share) / (10_000n - fee.total) + 1n;
    const byGross = paidGross === null ? 0n : (paidGross * share) / 10_000n + 1n;
    return byNet > byGross ? byNet : byGross;
  };
  let feeSeen = 0n;
  for (const [address, share] of new Map([[lc(SATO_FEE_RECIPIENT), 0n], ...fee.payments.map((p) => [lc(p.receiver), p.amount])])) {
    if (same(address, intent.taker)) continue; // the wallet paying itself is not a fee, and its balance is held above
    const arrived = received.get(address);
    const seen = arrived?.get(feeOut ? outKey : inKey) ?? 0n;
    const other = arrived?.get(feeOut ? inKey : outKey) ?? 0n;
    const most = mostOf(share);
    feeSeen += seen;
    if (seen > most) out.push(refusal("fee_exceeds_disclosed", "the fee address would receive more than the fee the transaction states", most.toString(), seen.toString()));
    if (other > 0n) out.push(refusal("fee_exceeds_disclosed", `the fee address would also receive ${feeOut ? intent.tokenIn.symbol : intent.tokenOut.symbol}, which the transaction does not state as a fee`, "0", other.toString()));
  }

  // A fee on transfer: the router reports what it paid out (its Swapped event); a token that keeps part of every
  // transfer delivers less than that to the agent. Only checked when buying a long-tail token.
  // CAVEAT (review, 2026-10-09): against the real router this cannot fire. MetaAggregationRouterV2 measures `returnAmount` as the
  // receiver's balance change, AFTER the token's own fee, so the event and the agent's balance agree. The check is kept as a cheap
  // consistency test (an injected or different router could disagree), and the kit does not claim to detect transfer fees with it;
  // what the sell-back round trip loses is what shows a fee, as a loss against the allowed band.
  // What the token itself kept (`paid_out`: what left the pools) is what taxFinding reads; it is said, never a refusal.
  let reportedOut = null;
  let paidOut = null;
  if (intent.longTail === "out") {
    const swapped = swappedOf(swapCall, intent);
    if (swapped) reportedOut = swapped.returnAmount;
    // A fee taken from the bought token was never on its way to the wallet, so it is not the token's own tax.
    paidOut = !feeOut ? paidGross : fee.inBps ? (paidGross * (10_000n - fee.total)) / 10_000n : paidGross > fee.total ? paidGross - fee.total : 0n;
    if (reportedOut !== null && reportedOut > paidOut) paidOut = reportedOut;
  }
  if (out.length) throw Object.assign(new Refused(out), { belowMinimum: out.every((r) => r.rule === "output_below_min_out") });

  return {
    paid_out: paidOut,
    source: deps.simulate ? "injected" : "eth_simulateV1",
    calls: got.length,
    gas_used: got.map((c) => String(uintOf(c.gasUsed) ?? "")),
    gas_limit: gas,
    in_delta: inDelta,
    out_delta: outDelta,
    fee_seen: feeSeen,
    reported_out: reportedOut,
    deltas: Object.fromEntries([...deltas].map(([k, v]) => [k, v])),
  };
}

// ---------------------------------------------------------------- a token that keeps part of every transfer

const addressOfTopic = (t) => `0x${String(t).slice(-40).toLowerCase()}`;

/**
 * What the swap's pools paid out of a token: the sum of what each address lost of it over the whole call. An address the token only
 * passes through nets to zero, so with an ordinary token this equals what the agent received, whatever the price did. What is
 * missing between the two went somewhere else on the way: the token's own transfer tax. Only addresses whose tokens can have reached
 * the agent count (`me`, followed back through the transfers): the token's own side moves, a burn or a payout from its treasury in the
 * same call, are not part of what this swap was paid.
 */
function paidOutOf(call, asset, me) {
  const net = new Map();
  const senders = new Map(); // receiver -> who sent to it
  for (const log of call?.logs ?? []) {
    const topics = log.topics ?? [];
    if (lc(log.address) !== asset || topics[0] !== TRANSFER_TOPIC || topics.length !== 3) continue;
    const value = uintOf(log.data) ?? 0n;
    if (value === 0n) continue;
    const from = addressOfTopic(topics[1]);
    const to = addressOfTopic(topics[2]);
    net.set(from, (net.get(from) ?? 0n) - value);
    net.set(to, (net.get(to) ?? 0n) + value);
    senders.set(to, [...(senders.get(to) ?? []), from]);
  }
  const upstream = new Set([lc(me)]);
  for (const at of upstream) for (const from of senders.get(at) ?? []) upstream.add(from); // a Set visits what is added while it is walked
  let paid = 0n;
  for (const [address, v] of net) if (v < 0n && upstream.has(address)) paid -= v;
  return paid;
}

/** The tax a simulation showed, in basis points (to the nearest: a token rounds in base units, and 3% is said as 3%), or 0 when what the pools paid out arrived. */
function taxBpsOf(sim) {
  const paid = sim.paid_out;
  if (paid === null || sim.out_delta <= 0n || paid <= sim.out_delta) return 0;
  const bps = Number(((paid - sim.out_delta) * 10_000n + paid / 2n) / paid);
  return bps > TRANSFER_FEE_TOLERANCE_BPS ? bps : 0;
}

/** The warning for that tax. `lowered`: the minimum was lowered by it, so it is always said; otherwise from the router's own word or from 3%. */
function taxFindings(intent, facts, sim, lowered) {
  const bps = taxBpsOf(sim);
  if (!bps) return [];
  const byRouter = sim.reported_out !== null && sim.reported_out > sim.out_delta;
  if (!lowered && !byRouter && bps < SEVERITY_PCT.caution * 100) return [];
  const d = (u) => unitsToDecimal(u, intent.tokenOut.decimals);
  const pct = bps / 100;
  return [
    finding(
      `transfer_tax_upto_${Math.ceil(pct)}pct`,
      severityOf(pct),
      `${intent.to} keeps part of every transfer: the swap pays out ${d(sim.paid_out)} and ${d(sim.out_delta)} reaches the wallet, ${pct}% less. You receive at least ${d(facts.minOut)}. Selling it can cost the same again.`,
    ),
  ];
}

/**
 * The kit's own simulation of the swap, allowing for a transfer tax when a long-tail token is bought.
 *
 * The router measures what the wallet received, so a taxed token fails the router's minimum and the swap reverts. When that is the ONLY
 * thing wrong, the same swap is simulated with no minimum, only to read the tax. The new minimum is the old one less that share, and
 * nothing for a worse price: a swap whose pools pay too little keeps its first refusal. Then `minReturnAmount`, that one field, is
 * changed in the transaction, the calldata goes through every check again, and the transaction that will be signed is simulated as it
 * is, with every check on what leaves and what reaches the wallet. Returns { sim, facts, tx, findings }.
 *
 * The share is never read against more than the quote (whatever else moved of the token in the same call), and the warning says the
 * share the minimum was lowered by, or the one the last simulation shows when that is larger. A tax that differs between the two
 * simulations is refused: the minimum would allow a loss that no simulation of the signed transaction explains.
 *
 * A SALE of such a token fails the same way, but there the tax and a worse price cannot be told apart, so its minimum is never lowered
 * here: it is refused, with the slippage that would let it through and what that allows (saleShortfall). The same goes for a token
 * bought with another token, when what falls short is not the bought token's own tax.
 */
async function simulateWithTax(args) {
  const { intent, facts, tx } = args;
  let first;
  try {
    const sim = await simulateAndCheck(args);
    return { sim, facts, tx, findings: taxFindings(intent, facts, sim, false) };
  } catch (err) {
    if (!(err instanceof Refused) || err.belowMinimum !== true || !intent.longTail) throw err;
    first = err;
  }
  const withMinimum = (min) => {
    const [params] = decodeFunctionData({ abi: KYBER_ROUTER_ABI, data: tx.data }).args;
    const data = encodeFunctionData({ abi: KYBER_ROUTER_ABI, functionName: "swap", args: [{ ...params, desc: { ...params.desc, minReturnAmount: min } }] });
    return { facts: { ...facts, minOut: min }, tx: { ...tx, data } };
  };
  let measured;
  try {
    measured = await simulateAndCheck({ ...args, ...withMinimum(1n) });
  } catch {
    throw first; // it fails without a minimum too: the tax is not what is wrong
  }
  const short = intent.tokenIn.major ? first : saleShortfall(first, intent, facts, measured.out_delta, args.deps);
  if (intent.longTail === "in") throw short;
  const againstQuote = (s) => (s.paid_out !== null && s.paid_out > facts.quoted ? { ...s, paid_out: facts.quoted } : s);
  measured = againstQuote(measured);
  const share = taxBpsOf(measured);
  if (!share) throw short;
  const lowered = (facts.minOut * measured.out_delta) / measured.paid_out;
  if (lowered <= 0n || measured.out_delta < lowered) throw short;
  const next = withMinimum(lowered);
  const checked = checkRouterCalldata(next.tx.data, { intent, minOut: lowered });
  if (checked.refusals.length) throw new Refused(checked.refusals);
  next.facts.calldata = checked.facts;
  const sim = await simulateAndCheck({ ...args, ...next });
  const last = againstQuote(sim);
  const lastShare = taxBpsOf(last);
  if (share - lastShare > TRANSFER_FEE_TOLERANCE_BPS) {
    throw new Refused([refusal("transfer_tax_changed", `${intent.to} kept ${share / 100}% of the transfer in one simulation and ${lastShare / 100}% in the next, so the kit cannot tell what this swap would deliver; nothing was signed. Try once more.`, share, lastShare)]);
  }
  return { sim, ...next, findings: taxFindings(intent, next.facts, lastShare > share ? last : measured, true) };
}

/** Room on top of what a sale was short by in the simulation, in basis points: the price moves a little before the next quote is signed. */
const SALE_ROOM_BPS = 50;
/** The most slippage Sato Hub's swap tool takes in a request, in basis points: naming more would send the owner into another refusal. */
const HUB_MAX_SLIPPAGE_BPS = 5_000;

/**
 * The refusal of a token sale that pays less than its minimum, with what to do: what the simulation returns, how far under the quote that
 * is, and the exact `--slippage-bps` that would let it through (with the owner's own cap named when it is lower). Same rule ids.
 */
function saleShortfall(first, intent, facts, returned, deps) {
  const short = facts.quoted - returned;
  if (returned <= 0n || short <= 0n) return first;
  const bps = Number((short * 10_000n + facts.quoted - 1n) / facts.quoted) + SALE_ROOM_BPS;
  if (bps <= intent.slippageBps) return first;
  const d = (u) =>`${unitsToDecimal(u, intent.tokenOut.decimals)} ${intent.to}`;
  const cap = (deps.policy ?? loadPolicy())?.max_slippage_bps;
  const raise = Number.isInteger(cap) && cap < bps ? ` The owner's slippage cap is ${cap} bps: \`sato-agent policy set --swap-slippage-bps ${bps}\` raises it.` : "";
  const found = `Selling ${intent.from} returns ${d(returned)} in the simulation, ${Number((short * 10_000n) / facts.quoted) / 100}% under the quote of ${d(facts.quoted)}: the token keeps part of every transfer, or the price moved.`;
  const help = bps > HUB_MAX_SLIPPAGE_BPS
    ? `${found} Letting it through would take --slippage-bps ${bps}, and Sato Hub quotes with ${HUB_MAX_SLIPPAGE_BPS} at most, so it cannot be sold here right now. Nothing was signed`
    : `${found} To sell it anyway, add --slippage-bps ${bps}: the sale then pays at least ${d((facts.quoted * BigInt(10_000 - bps)) / 10_000n)}.${raise} Nothing was signed`;
  return new Refused(first.refusals.map((r, i) => (i === 0 ? { ...r, message: `${r.message}. ${help}` } : r)));
}

// ---------------------------------------------------------------- the sell-back simulation (buying a long-tail token)

/** Why the sell-back leg could not be built: kind "no_route" (KyberSwap has no way to sell the token) or "unavailable" (its API did not answer). */
export class SellBackError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = "SellBackError";
    this.kind = kind;
  }
}

/**
 * A live KyberSwap route and build for selling `amountIn` of `tokenIn` for `tokenOut` from `taker`, with NO Sato fee
 * (this leg is only ever simulated, never sent). Straight to KyberSwap's public API, not through Sato Hub: Sato Hub's
 * build-tx writes a public record and this is a check, not a trade. Its answer is held to the same calldata rules as
 * the real swap before it is simulated.
 */
export async function buildKyberSellBack({ tokenIn, tokenOut, amountIn, taker, slippageBps = SELL_BACK_SLIPPAGE_BPS, chain = DEFAULT_EVM_CHAIN }, deps = {}) {
  const f = deps.kyberFetch ?? fetch;
  const base = deps.kyberApi ?? kyberApiBase(chain);
  const headers = { "user-agent": userAgent(), "x-client-id": "satohub", accept: "application/json" };
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const call = async (what, url, init = {}) => {
    let res;
    // One retry after a pause when KyberSwap's public API says "slow down" (429): the route and the build are two calls in a row.
    for (let attempt = 0; ; attempt++) {
      try {
        res = await f(url, { ...init, headers: { ...headers, ...(init.headers ?? {}) }, signal: AbortSignal.timeout(KYBER_TIMEOUT_MS) });
      } catch (err) {
        throw new SellBackError("unavailable", `KyberSwap's API did not answer for the ${what} (${errText(err).slice(0, 100)})`);
      }
      if (res.status === 429 && attempt === 0) {
        await sleep(1500);
        continue;
      }
      break;
    }
    let body = null;
    try {
      body = await res.json();
    } catch {
      /* handled below */
    }
    if (res.status === 429 || res.status >= 500) throw new SellBackError("unavailable", `KyberSwap's API answered ${res.status} for the ${what}`);
    if (!body || typeof body !== "object") throw new SellBackError("unavailable", `KyberSwap's API gave an answer the kit cannot read for the ${what}`);
    if (body.code !== 0 || !body.data) throw new SellBackError("no_route", `KyberSwap has no ${what}${body.message ? `: ${String(body.message).slice(0, 120)}` : ""}`);
    return body.data;
  };
  let routed = false;
  const leg = async (more = {}) => {
    const q = new URLSearchParams({ tokenIn: tokenIn.address, tokenOut: tokenOut.address, amountIn: amountIn.toString(), ...more });
    const { routeSummary: summary } = await call("route to sell it back", `${base}/routes?${q}`);
    if (!summary || typeof summary !== "object") throw new SellBackError("no_route", "KyberSwap returned no route to sell it back");
    routed = true;
    const built = await call("build of the sell-back", `${base}/route/build`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ routeSummary: summary, sender: taker, recipient: taker, slippageTolerance: slippageBps, source: "satohub" }),
    });
    return { summary, built };
  };
  // Market makers that sign their quotes (RFQ sources) can turn down a wallet that does not hold the token, and before the buy it
  // does not. So a route KyberSwap found and would not build is asked for once more without them.
  const { summary, built } = await leg().catch(async (err) => {
    if (!routed || err?.kind !== "no_route") throw err;
    return leg({ excludeRFQSources: "true" }).catch((again) => {
      throw again?.kind === "unavailable" ? again : err;
    });
  });
  return {
    to: built.routerAddress,
    data: built.data,
    value: uintOf(built.transactionValue ?? "0"),
    quoted_out: summary.amountOut != null ? String(summary.amountOut) : null,
    route_id: summary.routeID != null ? String(summary.routeID) : null,
  };
}

/**
 * What KyberSwap's public route API says `amountIn` of `tokenIn` returns in `tokenOut` right now (base units, a bigint), or
 * null when it has no answer. Straight to KyberSwap, not through Sato Hub: Sato Hub's build-tx writes a public record, and this
 * is only used to size a token sale against the owner's limits BEFORE Sato Hub is asked (run.js). It is advisory; the
 * quote Sato Hub gives is sized and checked again afterwards.
 */
export async function kyberPublicOut({ tokenIn, tokenOut, amountIn, chain = DEFAULT_EVM_CHAIN }, deps = {}) {
  const f = deps.kyberFetch ?? fetch;
  const q = new URLSearchParams({ tokenIn: tokenIn.address, tokenOut: tokenOut.address, amountIn: amountIn.toString() });
  try {
    const res = await f(`${deps.kyberApi ?? kyberApiBase(chain)}/routes?${q}`, { headers: { "user-agent": userAgent(), "x-client-id": "satohub", accept: "application/json" }, signal: AbortSignal.timeout(KYBER_TIMEOUT_MS) });
    if (!res.ok) return null;
    const body = await res.json();
    const out = uintOf(body?.data?.routeSummary?.amountOut);
    return out !== null && out > 0n ? out : null;
  } catch {
    return null;
  }
}

/**
 * What the sell-back test found when it has no return to show: `problem.code` is "cannot_sell_back" (no route, or the approval or the
 * sale fails) or "sell_back_unavailable" (the test could not run). A finding for the owner, never a refusal: the buy itself is checked apart.
 */
const sellBackProblem = (code, message, observed = null) => ({ checked: false, problem: { code, message, observed }, loss_bps: null });
const cannotSellBack = (message, observed) => sellBackProblem("cannot_sell_back", message, observed);
const sellBackUnavailable = (intent, why) => sellBackProblem("sell_back_unavailable", `the kit could not check that ${intent.to} can be sold back (${why})`);

/** How often the sell-back test runs when the price moves under it, and the room a retry leaves: 1/200 of what was bought (0.5%). */
const SELL_BACK_TRIES = 3;
const SELL_BACK_ROOM_DIVISOR = 200n;

/**
 * Sell back what a purchase of a long-tail token delivers, in ONE more eth_simulateV1 that repeats the buy and then sells
 * the amount the buy delivered (measured in the first simulation) back for the token it was paid with, through a live KyberSwap route
 * (pinned router, an exact approval of the token, no Sato fee). Returns the round trip's loss, or the problem that kept it from
 * having one. `allowed_loss_bps` (2 x slippage + one Sato fee + 3%) is what an ordinary token stays under; it is shown, not enforced.
 * The sell is never sent and costs no gas; the only cost is one more simulation and a KyberSwap route + build. A sell leg
 * that breaks the calldata rules is therefore a test that could not run, not a transaction to refuse.
 */
async function sellBackCheck({ intent, facts, tx, approvalNeeded, zeroFirst, sim, deps, getClient }) {
  const paidWith = intent.tokenIn;
  const token = intent.tokenOut;
  const chain = chainKeyOf(intent);
  const router = routerOf(chain);
  const build = deps.buildSellBack ?? ((args) => buildKyberSellBack(args, deps));
  const baseCalls = swapCalls({ intent, facts, tx, approvalNeeded, zeroFirst });
  const paidKey = assetKey(paidWith);
  const tokenKey = assetKey(token);
  const feeBps = BigInt(facts.feeBps);
  // ONE Sato fee: the buy leg pays it; the sell leg is simulated with no fee (below), so a second fee's worth of room would
  // only hide a sell tax (at 75 bps, three-quarters of a percent of it).
  const allowedLossBps = BigInt(2 * (deps.sellBackSlippageBps ?? intent.slippageBps)) + feeBps + BigInt(ROUND_TRIP_MARGIN_BPS);
  const minReturn = allowedLossBps >= 10_000n ? 0n : (intent.amountIn * (10_000n - allowedLossBps)) / 10_000n;

  let units = sim.out_delta;
  for (let attempt = 0; attempt < SELL_BACK_TRIES; attempt++) {
    if (units <= 0n) return cannotSellBack(`the swap delivers no ${token.symbol} to sell back`);
    let built;
    try {
      built = await build({ tokenIn: token, tokenOut: paidWith, amountIn: units, taker: intent.taker, slippageBps: SELL_BACK_SLIPPAGE_BPS, chain });
    } catch (err) {
      if (err instanceof SellBackError && err.kind === "no_route") return cannotSellBack(`${intent.to} cannot be sold back right now: ${err.message}`, "no_route");
      return sellBackUnavailable(intent, errText(err).slice(0, 200));
    }
    if (!built || typeof built.data !== "string" || !/^0x([0-9a-fA-F]{2}){4,}$/.test(built.data)) return sellBackUnavailable(intent, "the sell-back route came back without transaction data");
    if (!same(built.to, router)) return sellBackUnavailable(intent, "the sell-back route names a contract other than the pinned KyberSwap router");
    if (built.value !== undefined && built.value !== null && built.value !== 0n) return sellBackUnavailable(intent, `the sell-back route would also send ${evmChain(chain).native.symbol}`);

    // The sell-back transaction gets the real swap's calldata rules: pinned executor, the agent as receiver, the right tokens
    // and amount, no permit, and NO fee (this leg carries no Sato fee).
    const sellIntent = { chain, from: intent.to, to: intent.from, tokenIn: token, tokenOut: paidWith, amountIn: units, taker: intent.taker };
    const checked = checkRouterCalldata(built.data, { intent: sellIntent, minOut: null, sellBack: true });
    if (checked.refusals.length) return sellBackUnavailable(intent, `in the sell-back route: ${checked.refusals[0].message}`);

    const calls = [...baseCalls, ...sellBackCalls({ chain, token, units, data: built.data })];
    // The buy (and its approval) in one block, the token's approval and the sell in the NEXT one.
    let got;
    try {
      ({ got } = await runSimulation({ intent, calls, splitAt: baseCalls.length, deps, getClient }));
    } catch (err) {
      return sellBackUnavailable(intent, (err instanceof Refused ? err.refusals[0]?.message : errText(err))?.slice(0, 200) ?? "the simulation did not run");
    }
    const n = baseCalls.length;
    for (let i = 0; i < n; i++) {
      if (!callOk(got[i])) throw new Refused([refusal("simulation_failed", `${i === n - 1 ? "the swap" : "the approval"} would fail when repeated for the sell-back check: ${revertNote(got[i])}`, null, got[i].status ?? null)]);
    }
    const bought = assetDeltas(got.slice(0, n), intent.taker).deltas.get(tokenKey) ?? 0n;
    if (!callOk(got[n])) return cannotSellBack(`${intent.to} cannot be sold back: it will not let the router spend it (the approval would fail: ${revertNote(got[n])})`, "approve_reverts");
    if (!callOk(got[n + 1])) {
      // The price moved between two runs: this one bought less than the sale asks for, so the sale fails on the balance and says
      // nothing about the token. Sell what this run bought, less some room for the next move. A price that never holds still long
      // enough is a test that could not run, not a token that cannot be sold.
      if (bought > 0n && bought < units) {
        units = bought - bought / SELL_BACK_ROOM_DIVISOR;
        if (attempt + 1 < SELL_BACK_TRIES) continue;
        return sellBackUnavailable(intent, "its price kept moving while the kit was checking");
      }
      return cannotSellBack(
        `${intent.to} cannot be sold back: selling what this swap delivers would fail (${revertNote(got[n + 1])}). A token that blocks selling in the same block it was bought in looks the same to this check.`,
        "sell_reverts",
      );
    }

    const leg = assetDeltas([got[n + 1]], intent.taker);
    const out = [];
    for (const [asset, delta] of leg.deltas) {
      if (asset !== paidKey && asset !== tokenKey && delta < 0n) out.push(refusal("other_token_leaves", `the sell-back would also take ${asset === lc(NATIVE_PLACEHOLDER) ? evmChain(chain).native.symbol : asset} from the wallet`, "0", delta.toString()));
    }
    for (const l of leg.leaves) out.push(refusal("other_token_leaves", `the sell-back would move an ${l.kind} token out of the wallet`, null, l.asset));
    const tokenSold = -(leg.deltas.get(tokenKey) ?? 0n);
    if (tokenSold > units) out.push(refusal("outflow_exceeds_amount_in", `the sell-back would take more ${token.symbol} than it was asked to sell`, units.toString(), tokenSold.toString()));
    if (out.length) return sellBackUnavailable(intent, out[0].message);

    // A retry sells a little less than the buy delivered: what came back is counted for all of it, so the room is not read as a loss.
    const sold = leg.deltas.get(paidKey) ?? 0n;
    const returned = attempt > 0 && bought > units ? (sold * bought) / units : sold;
    const lossBps = Number(((intent.amountIn - returned) * 10_000n) / intent.amountIn);
    // A large loss is flagged with its figure (run.js baseConfirm); what an ordinary token stays under is kept beside it.
    return {
      checked: true,
      source: "KyberSwap route, eth_simulateV1",
      sold_units: units,
      returned_units: returned,
      asset: intent.from,
      amount_in_units: intent.amountIn,
      loss_bps: lossBps,
      allowed_loss_bps: Number(allowedLossBps),
      minimum_return_units: minReturn,
      quoted_return: built.quoted_out ?? null,
      route_id: built.route_id ?? null,
      gas_used: { approve: String(uintOf(got[n].gasUsed) ?? ""), sell: String(uintOf(got[n + 1].gasUsed) ?? "") },
      attempts: attempt + 1,
    };
  }
  return cannotSellBack(`${intent.to} could not be sold back in the simulation`);
}

// ---------------------------------------------------------------- verify

const VERIFIED = new WeakSet();

function deepFreeze(o) {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

async function readAllowance({ token, owner, spender, blockNumber, deps, getClient }) {
  if (deps.readAllowance) return deps.readAllowance({ token, owner, spender, blockNumber });
  return getClient().pub.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [owner, spender], ...(blockNumber !== undefined ? { blockNumber } : {}) });
}

/**
 * Check a Sato Hub swap response against the intent, then simulate it ourselves.
 * Throws Refused (with rule ids) unless every check passes; nothing is signed or
 * reserved here. Returns the verified plan, frozen. executeBaseSwap only accepts
 * a plan that came out of this function.
 *
 * deps: { verifySignature, simulate, readAllowance, c, now, maxAgeMs, usdNotional }
 */
export async function verifyBaseSwapPlan(response, intent, deps = {}) {
  const chain = chainKeyOf(intent);
  const router = routerOf(chain);
  let client;
  const getClient = () => (client ??= deps.c ?? clients(undefined, chain));
  const now = deps.now ?? Date.now();

  if (!response || typeof response !== "object") throw new Refused([refusal("response_mismatch", "no response to check")]);
  const paused = satoPausedMessage(response, "swap"); // also here: a response handed straight to the verifier
  if (paused) throw new Refused([refusal("sato_paused", paused)]);
  const nothing = noTransaction(response, "swap");
  if (nothing) throw new Refused([nothing]);
  const { findings: signatureFindings, ...signature } = await checkSignature(response, deps, now, "swap");
  // Sato Hub's update notice for an older kit, read only from an answer it signed. Display only: nothing below reads it.
  const kitUpdate = signature.verified ? verifiedKitUpdate(response) : null;

  const { refusals, facts: disclosed } = staticChecks(response, intent);
  if (refusals.length) throw new Refused(refusals);
  // Sato Hub's own warnings. They are said to the owner; no check below rests on them.
  const hubSays = hubNotes(response, { chain });

  let allowance = null;
  if (!intent.tokenIn.native) {
    try {
      allowance = await readAllowance({ token: intent.tokenIn.address, owner: intent.taker, spender: router, deps, getClient });
    } catch (err) {
      throw new Refused([refusal("simulation_unavailable", `the allowance could not be read (${String(err.shortMessage || err.message).slice(0, 200)}), so nothing can be simulated`)]);
    }
  }
  const approvalNeeded = !intent.tokenIn.native && allowance < intent.amountIn;

  const zeroFirst = approvalNeeded && needsZeroFirst(chain, intent.tokenIn, allowance, intent.amountIn);
  // The transaction from here on is the one that was simulated: with a taxed token, its minimum is lowered by the tax (simulateWithTax).
  const { sim, facts, tx, findings } = await simulateWithTax({ intent, facts: disclosed, tx: response.tx, approvalNeeded, zeroFirst, deps, getClient });
  if (response.simulation?.ok !== true && !hubSays.some((f) => f.code.startsWith("simulation_"))) {
    const said = response.simulation?.ok === false ? "In Sato Hub's own simulation this swap did not go through." : "Sato Hub could not simulate this swap.";
    findings.push(finding("hub_simulation_unavailable", "info", `${said} The kit simulated the exact transaction itself, and it goes through.`));
  }

  // The fee, as the transaction takes it, set against what Sato Hub said and publishes. Told, never refused.
  const { fee } = facts.calldata;
  const tier = tierOf(intent);
  facts.feeBps = feeBpsTaken({ fee, intent, sim, rates: [response.sato_fee_bps, PUBLISHED_FEE_BPS[tier]] });
  const strangers = strangersIn(fee.payments);
  const feeSays = [...satoFeeFindings({ response, bps: facts.feeBps, tier, what: "swap" }), ...strangers.map((a) => feeRecipientFinding(a, "swap"))];

  // Buying a long-tail token: sell everything it delivers straight back, in one more simulation. What it finds is told
  // to the owner, who chooses (the sell-back is run in a second simulated block).
  const sellBack = intent.longTail === "out" ? await sellBackCheck({ intent, facts, tx, approvalNeeded, zeroFirst, sim, deps, getClient }) : null;

  // What counts against the owner's limits: the stablecoin leg, measured. A USDC sale is the amount itself;
  // an ETH sale is the USDC the kit's own simulation shows coming back, or the caller's figure if higher.
  // The stablecoin is the chain's real contract (src/chains.js), never a token that calls itself USDC, and its own
  // decimals turn units into dollars. When neither side is a stablecoin (ETH against a long-tail token, or two tokens)
  // there is no stable leg to measure: the caller's independent figure is the value.
  const feeOut = fee.side === "out";
  const stableIn = stableByAddress(chain, intent.tokenIn.address);
  const stableOut = stableByAddress(chain, intent.tokenOut.address);
  const stableLeg = stableIn ? intent.amountIn : stableOut ? sim.out_delta + (feeOut ? sim.fee_seen : 0n) : 0n;
  const measured = unitsToUsd(stableLeg, (stableIn ?? stableOut ?? defaultStable(chain)).decimals);
  const claimed = Number.isFinite(deps.usdNotional) && deps.usdNotional > 0 ? deps.usdNotional : 0;
  const usd = Math.max(measured, claimed);
  // The major side's amount as the simulation measured it (fee included on a sale), for the caller's own pricing of an ETH leg.
  // Null when there is no single major side: two majors, or two long-tail tokens.
  const majorLeg = intent.longTail === null || (!intent.tokenIn.major && !intent.tokenOut.major) ? null : intent.tokenIn.major ? { asset: intent.from, units: intent.amountIn } : { asset: intent.to, units: sim.out_delta + (feeOut ? sim.fee_seen : 0n) };

  // Shown with the quote; an owner's network fee cap refuses here, before anything is reserved or any approval is signed.
  const gas_estimate = await swapFeeEstimate({ chain, sim, c: deps.c ?? client, deps, tx: { to: getAddress(tx.to), data: tx.data, value: facts.value } });
  assertEstimateUnderCap(gas_estimate, chain, deps.policy ?? loadPolicy());
  const plan = deepFreeze({
    gas_estimate,
    verified: true,
    verified_at: new Date(now).toISOString(),
    verified_at_ms: now,
    chain,
    chain_id: evmChain(chain).chainId,
    venue: VENUE,
    route_id: response.route_id ?? null,
    receipt_url: response.receipt_url ?? null,
    /** The referrer the request carried (display and the settlement report only), and what the signed answer says about it. */
    referrer_sent: intent.referrer ?? null,
    referral: readReferral(response.referral),
    gate: response.gate?.verdict ?? null,
    /** What Sato Hub's gate looked at and did not clear ({ verdict, targets: [{ target, verdict, rule }] }), for the owner's check gate and the display. */
    gate_view: signedGate(response.gate, signature.verified),
    from: intent.from,
    to: intent.to,
    token_in: { ...intent.tokenIn },
    token_out: { ...intent.tokenOut },
    taker: intent.taker,
    amount_in: intent.amountIn,
    quoted_out: facts.quoted,
    min_out: facts.minOut,
    /** What the router itself will enforce, as decoded from the transaction (Kyber's rounding: 1 base unit under min_out, 2 when the fee is on the output). */
    min_out_in_transaction: facts.calldata.min_return_amount,
    slippage_bps: intent.slippageBps,
    usd,
    router: getAddress(tx.to),
    tx: { to: getAddress(tx.to), data: tx.data, value: facts.value, gas_hint: uintOf(tx.gas) },
    approval: { needed: approvalNeeded, token: intent.tokenIn.native ? null : intent.tokenIn.address, spender: router, amount: intent.amountIn, allowance_before: allowance, ...(zeroFirst ? { zero_first: true } : {}) },
    // Read from the transaction: the rate, who receives it (an address that is not Sato Hub's first; null with no fee) and the side it is
    // taken on. The tier is the one Sato Hub named, unless it named none or a dearer one than the kit reads. Its sentence is kept only when
    // it is about this fee.
    fee: {
      bps: facts.feeBps,
      tier: Object.hasOwn(TIER_ORDER, response.sato_fee_tier ?? "") && TIER_ORDER[response.sato_fee_tier] < TIER_ORDER[tier] ? response.sato_fee_tier : tier,
      recipient: strangers[0] ?? fee.payments[0]?.receiver ?? null,
      ...(fee.payments.length > 1 ? { recipients: fee.payments.map((p) => p.receiver) } : {}),
      disclosure: typeof response.disclosure === "string" && response.disclosure.trim() && response.sato_fee_bps === facts.feeBps ? response.disclosure : null,
      side: fee.side,
      side_disclosed: facts.feeSideDisclosed,
      seen_in_simulation: sim.fee_seen,
    },
    /** Which side is the long-tail token: "in" (selling it), "out" (buying it, also when it is paid for with another long-tail token) or null (two majors). */
    long_tail: intent.longTail,
    major_leg: majorLeg,
    /** The route's own market figures, if Sato Hub's answer carries them (for display; not enforced here). */
    market: facts.market,
    /** The sell-back simulation (buying a long-tail token only): what selling the purchase straight back returned. */
    sell_back: sellBack,
    /** What this check found that the owner is told (./warnings.js): Sato Hub's warnings first, then the kit's own. */
    findings: [...hubSays, ...signatureFindings, ...feeSays, ...findings],
    simulation: sim,
    signature,
    /** Sato Hub's notice that a newer kit is needed (src/kit-update.js), or null. Display only. */
    kit_update: kitUpdate,
  });
  VERIFIED.add(plan);
  return plan;
}

/** Plan with Sato Hub, then verify. What the CLI calls for both a real swap and a dry run. */
export async function planAndVerifyBaseSwap(args, deps = {}) {
  // Before Sato Hub is asked: that call writes a public record. The one exception is selling a long-tail token for
  // USDC or ETH: its USD value is not known until the quote (there is no independent price for the token), so the
  // caller says so with `usdFromQuote` and sizes the trade from the major leg afterwards (src/swap/run.js). No USD
  // hint is then sent to Sato Hub, and executeBaseSwap still requires the caller's figure to sign.
  if (!deps.usdFromQuote && deps.unpriced !== true) requireUsdNotional(deps.usdNotional, "planning a swap");
  const { response, intent } = await planBaseSwap(args, deps);
  return verifyBaseSwapPlan(response, intent, deps);
}

/** A JSON-safe, display-ready view of a verified plan (no bigints). Safe to print and to put in an approval intent. */
export function summarizeBaseSwapPlan(plan) {
  const d = (units, token) => unitsToDecimal(units, token.decimals);
  return {
    chain: chainKeyOf(plan),
    venue: plan.venue,
    route_id: plan.route_id,
    receipt_url: plan.receipt_url,
    // `address`, `name` and `decimals` come from the chain (a long-tail token) and are display data; the symbol is the contract's own word.
    sell: { asset: plan.from, address: plan.token_in.address, name: plan.token_in.name ?? null, amount: d(plan.amount_in, plan.token_in) },
    buy: {
      asset: plan.to,
      address: plan.token_out.address,
      name: plan.token_out.name ?? null,
      quoted: d(plan.quoted_out, plan.token_out),
      minimum: d(plan.min_out, plan.token_out),
      minimum_in_transaction: plan.min_out_in_transaction === undefined ? null : d(plan.min_out_in_transaction, plan.token_out),
      slippage_bps: plan.slippage_bps,
    },
    usd: plan.usd,
    router: plan.router,
    approval: plan.approval.needed ? { token: plan.from, address: plan.approval.token, spender: plan.approval.spender, amount: d(plan.approval.amount, plan.token_in), exact: true, ...(plan.approval.zero_first ? { zero_first: true, open_allowance: d(plan.approval.allowance_before, plan.token_in) } : {}) } : null,
    // `side`: where the fee is taken, "in" (from what is sold) or "out" (from what is received).
    sato_fee: { bps: plan.fee.bps, tier: plan.fee.tier ?? null, percent: feePercent(plan.fee.bps), recipient: plan.fee.recipient, disclosure: plan.fee.disclosure, side: plan.fee.side ?? "in", asset: (plan.fee.side ?? "in") === "out" ? plan.to : plan.from },
    // null when no referrer was sent; otherwise whether Sato Hub's signed answer recorded it (display only).
    referral: referralView(plan.referrer_sent ?? null, plan.referral ?? null, plan.fee.bps),
    long_tail: plan.long_tail ? { side: plan.long_tail, role: plan.long_tail === "out" ? "buying" : "selling", asset: plan.long_tail === "out" ? plan.to : plan.from, address: (plan.long_tail === "out" ? plan.token_out : plan.token_in).address } : null,
    market: plan.market ?? null,
    sell_back: plan.sell_back
      ? plan.sell_back.problem
        ? { checked: false, problem: plan.sell_back.problem.code, message: plan.sell_back.problem.message, loss_bps: null, simulated_only: true }
        : {
          checked: true,
          sold: d(plan.sell_back.sold_units, plan.token_out),
          returned: d(plan.sell_back.returned_units, plan.token_in),
          asset: plan.sell_back.asset,
          loss_bps: plan.sell_back.loss_bps,
          allowed_loss_bps: plan.sell_back.allowed_loss_bps,
          route_id: plan.sell_back.route_id,
          simulated_only: true,
        }
      : null,
    ...(plan.kit_update ? { kit_update: plan.kit_update } : {}),
    ...(plan.gas_estimate ? { gas_estimate: plan.gas_estimate } : {}),
    simulation: {
      source: plan.simulation.source,
      sell_leaves: d(-plan.simulation.in_delta, plan.token_in),
      buy_arrives: d(plan.simulation.out_delta, plan.token_out),
    },
  };
}

/** Plan + verify (every check, including the kit's own simulation); nothing reserved or signed. Still writes a Sato Hub record. */
export async function dryRunBaseSwap(args, deps = {}) {
  const plan = await planAndVerifyBaseSwap(args, deps);
  return { dry_run: true, simulated: true, ...summarizeBaseSwapPlan(plan) };
}

// ---------------------------------------------------------------- execute

const approveData = (amount, chain = DEFAULT_EVM_CHAIN) => encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [routerOf(chain), amount] });
const errText = (err) => String(err?.shortMessage || err?.message || err);

/**
 * What the agent received, and how that was read: { units, basis } or null.
 * - a token: its Transfer logs in the receipt ("receipt_logs");
 * - native ETH (no Transfer log): the pinned router's own Swapped event in the receipt
 *   ("router_event"), when it names the agent as receiver; otherwise the balance change
 *   at the receipt's block ("balance_change"). The balance read needs a node that has
 *   that block, which a load-balanced public RPC may not right away (live, 2026-10-09).
 */
async function measureOutput({ plan, receipt, c }) {
  const me = lc(plan.taker);
  if (!plan.token_out.native) {
    try {
      const logs = parseEventLogs({ abi: erc20Abi, logs: receipt.logs, eventName: "Transfer" }).filter((l) => same(l.address, plan.token_out.address));
      return { units: logs.reduce((sum, l) => sum + (lc(l.args.to) === me ? l.args.value : 0n) - (lc(l.args.from) === me ? l.args.value : 0n), 0n), basis: "receipt_logs" };
    } catch {
      return null;
    }
  }
  try {
    const swapped = parseEventLogs({ abi: KYBER_SWAPPED_EVENT, logs: receipt.logs, eventName: "Swapped" }).filter(
      (l) => same(l.address, routerOf(chainKeyOf(plan))) && same(l.args.dstReceiver, plan.taker) && same(l.args.dstToken, plan.token_out.address),
    );
    if (swapped.length === 1) return { units: swapped[0].args.returnAmount, basis: "router_event" };
  } catch {
    /* fall through to the balance change */
  }
  try {
    const [after, beforeBlock] = await Promise.all([
      c.pub.getBalance({ address: plan.taker, blockNumber: receipt.blockNumber }),
      c.pub.getBalance({ address: plan.taker, blockNumber: receipt.blockNumber - 1n }),
    ]);
    const gas = receipt.gasUsed * receipt.effectiveGasPrice + (receipt.l1Fee ?? 0n);
    return { units: after - beforeBlock + gas, basis: "balance_change" };
  } catch {
    return null;
  }
}

/**
 * Sign and send a verified plan under the owner's limits.
 *
 * Order, and what each failure does to the reservation:
 *   reserve (Refused: nothing reserved) -> approve (exact amount, pinned router, only if short)
 *   -> swap, hash recorded before broadcast -> receipt -> read the output -> record.
 * Pending (unknown outcome) keeps the spend counted: once signed bytes were handed to an RPC,
 * a refusal or a revert gives it back only with proof (`sendFailed`, `revertFailed` in
 * src/base.js). A failure before anything was signed gives it back at once.
 *
 * An approval WE granted is never left behind: if the swap then fails for good (or
 * leaves allowance unspent), the allowance is set back to 0 (gas only, not counted)
 * and the outcome is recorded; if that reset itself fails the ledger row says the
 * allowance is still open, how much, and to whom. After an unknown swap outcome the
 * allowance is left alone, because the swap may still land and use it.
 *
 * The whole sequence runs under one lock ("base-swap"), so two swaps never interleave
 * (one's exact approval overwriting the other's, or one's reset cancelling the other's).
 * The plan's age is checked when the lock is taken AND again right before the swap is
 * signed (the approval wait can be long): a plan that has aged out by then is refused
 * with plan_expired, nothing is spent and the approval is set back to 0.
 *
 * deps: { c, policy, readAllowance, now, clock, maxAgeMs, lockWaitMs, usdNotional, unpriced, warnings }
 * `usdNotional` is required, unless the caller says `unpriced: true`: the row then has no dollar value, and says so. `warnings`: what
 * the owner was told about this trade, for the ledger row.
 */
export async function executeBaseSwap(plan, deps = {}) {
  if (!plan || !VERIFIED.has(plan)) throw new Refused([refusal("plan_not_verified", "only a plan that passed verifyBaseSwapPlan can be signed")]);
  const usdNotional = deps.unpriced === true ? 0 : requireUsdNotional(deps.usdNotional, "signing a swap");
  return withLock(() => executeLocked(plan, { ...deps, usdNotional }), { name: lockName(chainKeyOf(plan), "swap"), waitMs: deps.lockWaitMs ?? 120_000 });
}

async function executeLocked(plan, deps) {
  const clock = deps.clock ?? (() => deps.now ?? Date.now());
  const maxAge = deps.maxAgeMs ?? MAX_AGE_MS;
  const now = clock();
  if (now - plan.verified_at_ms > maxAge) {
    throw new Refused([refusal("plan_stale", "the checked plan is more than two minutes old; plan it again", "120s", plan.verified_at)]);
  }
  const chain = chainKeyOf(plan);
  const router = routerOf(chain);
  const explorerOf = (hash) => explorer(chain, hash);
  const c = deps.c ?? clients(undefined, chain);
  // A client for another chain would sign for this one and broadcast on that one: stopped before the ledger or any signing.
  assertClientChain(c, chain, "swap");
  if (!same(c.account.address, plan.taker)) throw new Refused([refusal("taker_mismatch", "the plan was built for a different wallet than the one signing", plan.taker, c.account.address)]);
  // The larger of what verify measured and the caller's independent figure is what counts against the limits.
  const usd = Math.max(plan.usd, deps.usdNotional);
  // A value nobody knows is recorded as unknown (null), and only when the caller said so; a measured stablecoin leg always counts.
  const unpriced = !(usd > 0);
  if (unpriced && deps.unpriced !== true) throw new Refused([refusal("usd_unknown", "the swap's USD value is unknown, so it cannot be held to the limits")]);

  if (plan.approval.needed) await assertSwapCovered(plan, c);

  const display = (units, token) => unitsToDecimal(units, token.decimals);
  const entry = await reserve(deps.policy ?? loadPolicy(), {
    kind: "swap",
    chain,
    usd: unpriced ? null : usd,
    ...(unpriced ? { unpriced: true } : {}),
    to: plan.router,
    venue: plan.venue,
    asset_in: plan.from,
    asset_out: plan.to,
    amount_in: display(plan.amount_in, plan.token_in),
    amount_in_units: plan.amount_in.toString(),
    min_out: display(plan.min_out, plan.token_out),
    min_out_units: plan.min_out.toString(),
    slippage_bps: plan.slippage_bps, // held to the owner's cap again, under the lock
    route_id: plan.route_id,
    sato_fee_bps: plan.fee.bps,
    sato_fee_recipient: plan.fee.recipient,
    sato_fee_side: plan.fee.side ?? "in",
    // The token contracts, so a row never rests on a symbol alone (a long-tail token can call itself anything).
    token_in: plan.token_in.address,
    token_out: plan.token_out.address,
    ...(plan.long_tail ? { long_tail: plan.long_tail } : {}),
    ...(plan.sell_back ? { sell_back_loss_bps: plan.sell_back.loss_bps } : {}),
    ...(deps.warnings?.length ? { warnings: deps.warnings } : {}),
  });

  let approveTx = null;
  let approvedHere = false;
  // After our approval lands, the transactions that follow it take the next nonces we already
  // know. A public RPC is load-balanced: right after a block it can answer from a node that has
  // not seen the approval yet (nonce, allowance and gas estimates all stale). Seen live 2026-10-09:
  // the swap's gas estimate reverted with TRANSFER_FROM_FAILED and the swap was never sent.
  let nextNonce;
  const reader = (blockNumber) => readAllowance({ token: plan.token_in.address, owner: plan.taker, spender: router, blockNumber, deps, getClient: () => c });

  /**
   * A note on a row that is signed already, so it counts. A ledger that cannot be written must not hide what is thrown or returned
   * next: that the outcome is unknown, or that an approval is still open.
   */
  const noted = (fields) => {
    try {
      record({ id: entry.id, ...fields });
    } catch {
      // the caller says it instead
    }
  };

  /** What the signer is told an approval of this swap is: the token, the pinned router and exactly `units` (0 to take it back). */
  const approvalSigning = (requestId, units) => ({ signer: deps.signer, requestId, purpose: "evm_approve_exact", expect: { asset: plan.token_in.address, spender: router, amountUnits: units } });

  /**
   * Put an allowance WE granted back to 0. Never throws: the answer says what happened, and so does the ledger row when it can be
   * written. `force`: the swap did not use it, so it is reset without reading it first (a stale read
   * says 0 and would leave the approval open).
   */
  const resetAllowance = async ({ force = false, block } = {}) => {
    let left = null;
    try {
      if (force) left = plan.amount_in; // what we granted; a swap that failed or never went out pulled nothing
      else {
        // While it is asked again the row says so: one that is cut off here must not read as an approval that was used up.
        let waited = false;
        let byBlock = false;
        left = await allowanceLeft((at) => ((byBlock = at != null), reader(at)), c, { block, onWait: () => ((waited = true), noted({ allowance: "not_checked", allowance_spender: router, allowance_token: plan.token_in.address })) });
        if (left === 0n) {
          if (waited && byBlock) noted({ allowance: "none_left" }); // a 0 from the last try can be an old one: `overview` reads such a row again
          return { state: "none_left" };
        }
      }
      const resetTx = { to: plan.token_in.address, data: approveData(0n, chain) };
      // Where the gas includes an L1 data cost (Arbitrum) the reset gets the node's estimate when it has one; a reset must still go
      // out when the node will not estimate it (the approval would stay open), so it falls back to a generous fixed limit.
      const resetGas = evmChain(chain).simulation.exactGasEstimate
        ? await exactGasLimit(c, chain, resetTx, RESET_GAS, { deps, what: "approval reset" }).catch(() => RESET_GAS_L1_FALLBACK)
        : undefined;
      const r = await signAndSend(
        c,
        { ...resetTx, ...(nextNonce !== undefined ? { nonce: nextNonce, gas: RESET_GAS } : {}), ...(resetGas !== undefined ? { gas: resetGas } : {}) },
        (hash, at) => record({ id: entry.id, allowance: "reset_signed", allowance_tx: hash, allowance_spender: router, ...resetQueueFields(at) }),
        { counted: false, chain, ...approvalSigning(requestIdFor(entry, "reset"), 0n) },
      );
      if (r.status !== "success") throw new Error(`the reset reverted: ${explorerOf(r.transactionHash)}`);
      noted({ allowance: "reset", allowance_tx: r.transactionHash, allowance_spender: router }); // it landed: 0, whatever the ledger does
      return { state: "reset", tx: r.transactionHash };
    } catch (err) {
      // The swap went through and the reset was sent with no outcome seen: ask the chain, as it is now, before saying the approval is open.
      if (!force && err instanceof Pending && (await allowanceLeft(() => reader(), c).catch(() => null)) === 0n) {
        noted({ allowance: "not_checked", allowance_spender: router, allowance_token: plan.token_in.address }); // `overview` reads it again
        return { state: "none_left", unseen: unseenResetNote(err, { symbol: plan.from, spender: "the router", chain: evmChain(chain).label, explorerOf }) };
      }
      noted({ allowance: "left_open", allowance_left_units: left === null ? null : left.toString(), allowance_spender: router, allowance_token: plan.token_in.address, allowance_error: errText(err), ...(err.walletUnreachable ? { allowance_wallet_unreachable: true } : {}) });
      return { state: "left_open", amount: left, error: errText(err) };
    }
  };
  /** For an error thrown after our approval was signed: what became of the swap (`rest`) and of the allowance, for --json. */
  const signedApproval = (err, more) => afterSigning(err, { step: `the ${plan.from} approval for this swap`, verify: ["history", "--since", "24h"], ...more });
  const withNote = (err, a, rest) => {
    let note = "";
    if (a?.state === "reset") note = `The ${plan.from} approval granted for this swap was set back to 0 (${explorerOf(a.tx)}).`;
    else if (a?.state === "left_open") note = `The ${plan.from} approval granted for this swap could not be set back to 0 (${a.error}). The pinned KyberSwap router may still spend up to ${a.amount === null ? plan.amount_in : a.amount} base units of ${plan.from}; the owner can reset it with an approve(router, 0) transaction.`;
    if (note) {
      err.message += `\n${note}`;
      if (err.shortMessage) err.shortMessage += `\n${note}`; // the CLI prints this one, when an error has it
    }
    return signedApproval(err, { rest, note, open: a?.state === "left_open" });
  };

  /** The approval of this swap, for the owner's words about one that is open or may become so (src/text.js). */
  const approval = { kind: "swap", spender: router, token: plan.token_in.address, symbol: plan.from, amount: display(plan.amount_in, plan.token_in) };

  // --- approval (exact amount, pinned router, only when the allowance is short)
  let current = plan.token_in.native ? null : undefined;
  if (current === undefined) {
    try {
      current = await reader();
    } catch (err) {
      release(entry, "failed before signing", { error: errText(err) });
      throw err;
    }
  }
  // The hash of the approval of 0 sent first, where the token needs one and an older approval was open (needsZeroFirst).
  let approveZeroTx = null;
  if (current !== null && current < plan.amount_in) {
    /** One approval to the pinned router: signed, sent, waited for and proven, under this swap's reservation. */
    const sendApproval = async (step, units, onSigned, mayLand) => {
      let r;
      try {
        const tx = { to: plan.token_in.address, data: approveData(units, chain) };
        const approveGas = evmChain(chain).simulation.exactGasEstimate ? { gas: await exactGasLimit(c, chain, tx, SIM_GAS_APPROVE, { deps, what: "approval" }) } : {};
        // After our own approval of 0: the next nonce and a fixed gas, as a node that has not seen it yet would estimate this one as failing.
        const follow = nextNonce !== undefined ? { nonce: nextNonce, gas: SIM_GAS_APPROVE } : {};
        r = await signAndSend(c, { ...tx, ...approveGas, ...follow }, onSigned, { chain, ...approvalSigning(requestIdFor(entry, step), units) });
      } catch (thrown) {
        r = await sendFailed(entry, thrown, c).catch(mayLand);
      }
      if (r.status !== "success") r = await revertFailed(entry, r, c, { chain, what: "the approval" }).catch(mayLand);
      if (Number.isInteger(r.sentNonce)) nextNonce = r.sentNonce + 1;
      return r;
    };
    if (needsZeroFirst(chain, plan.token_in, current, plan.amount_in)) {
      // The line reads as an approval step (never as the swap), and carries no approve_tx: an approval of 0 leaves nothing open.
      await sendApproval("zero", 0n, (hash, at) => {
        approveZeroTx = hash;
        record({ id: entry.id, status: "approval_signed", step: "approve", tx: hash, approve_zero_tx: hash, ...at });
      }, (err) => {
        const then = err.details?.sent === false ? "It was signed and not sent, so it changed nothing onchain." : "If it lands it only closes that approval.";
        if (err instanceof Pending) err.message += `\nThis was the step that sets the open ${plan.from} approval to 0, not the swap, which was not signed. ${then}`;
        throw err;
      });
    }
    /** Held at the approval itself: say that it may still land, and stay open; or that it was never sent (the kit was stopped). */
    const mayLand = (err) => {
      if (err instanceof Pending) err.message += `\n${(err.details?.sent === false ? approvalUnsent : approvalMayLand)(approval)}`;
      throw err;
    };
    let r;
    try {
      r = await sendApproval("approve", plan.amount_in, (hash, at) => {
        approveTx = hash;
        record({ id: entry.id, status: "approval_signed", step: "approve", tx: hash, approve_tx: hash, ...at });
      }, mayLand);
    } catch (err) {
      if (!approveZeroTx) throw err;
      // The older approval is closed and the new one did not go through: say what changed. Running the swap again approves from 0.
      const note = `The ${plan.from} approval that was open to the router was set to 0 first (${explorerOf(approveZeroTx)}).${err instanceof Pending ? "" : " This run opened no new one; run the same swap again and it approves, then swaps."}`;
      err.message += `\n${note}`;
      if (err.shortMessage) err.shortMessage += `\n${note}`;
      // The second approval is named only when it has a transaction; with none, only the approval of 0 is confirmed.
      const step = approveTx ? `an approval of 0 and then the ${plan.from} approval for this swap` : `an approval of 0 for ${plan.from}`;
      throw signedApproval(err, { step, rest: "The swap was not signed.", note });
    }
    approvedHere = true;
    record({ id: entry.id, status: "approved", step: "approve", approve_tx: r.transactionHash });
  }

  // --- the swap
  // Right after our own approval, the swap takes the next nonce and the gas our simulation measured,
  // so nothing depends on a node that may not have seen the approval yet. With no approval just sent (a sale of the chain's own coin, or
  // an approval already open) the node estimates it first, and the limit is never under the one our simulation gives.
  const limit = await signedSwapGas(plan, c);
  const gasAndNonce = nextNonce !== undefined ? { nonce: nextNonce, gas: limit } : { gasFloor: limit };
  // The approval wait can take a while. Prices move, so the plan's age is checked again right before signing.
  const ageNow = clock();
  if (ageNow - plan.verified_at_ms > maxAge) {
    release(entry, "plan expired before the swap was signed", { plan_verified_at: plan.verified_at });
    const expired = new Refused([refusal("plan_expired", "the checked plan became more than two minutes old while the approval was going through, so the swap was not signed; plan it again", "120s", plan.verified_at)]);
    throw approvedHere ? withNote(expired, await resetAllowance({ force: true }), "The swap was not signed.") : expired;
  }
  let receipt;
  try {
    const swapTx = { to: plan.tx.to, data: plan.tx.data, value: plan.tx.value };
    const swapGas = evmChain(chain).simulation.exactGasEstimate ? { gas: await exactGasLimit(c, chain, swapTx, limit, { deps, what: "swap", ...(approvedHere ? { unsigned: "the approval was signed, the swap was not" } : {}) }) } : {};
    assertJobMinimum(entry, plan.min_out);
    // What the signer is told: what is sold and how much, the pinned router, and what comes back. It reads the call for the receiver.
    const expect = { asset: plan.token_in.native ? "native" : plan.token_in.address, amountUnits: plan.amount_in, recipient: router, outputAsset: plan.token_out.address };
    receipt = await signAndSend(c, { ...swapTx, ...gasAndNonce, ...swapGas }, (hash, at) => record({ id: entry.id, status: "signed", step: "swap", tx: hash, ...at }), { chain, signer: deps.signer, requestId: requestIdFor(entry, "swap"), purpose: "evm_swap", expect });
  } catch (thrown) {
    let err = null;
    try {
      receipt = await sendFailed(entry, thrown, c); // in a block after all: go on as with any other swap
    } catch (e) {
      err = e;
    }
    if (err instanceof Pending) {
      if (!approvedHere) throw err;
      // may still land, or signed and stopped before it was sent: stays counted, allowance untouched
      const unsent = err.details?.sent === false;
      const note = (unsent ? approvalLeftUnsent : approvalLeftOpen)(approval);
      noted({ allowance: "left_open", allowance_left_units: plan.amount_in.toString(), allowance_spender: router, allowance_token: approval.token, allowance_reason: unsent ? "the swap was signed and not sent, so it did not use the approval" : "the swap may still use it" });
      err.message += `\n${note}`;
      throw signedApproval(err, { rest: unsent ? "The swap was signed and not sent." : "The swap's outcome is not known.", note });
    }
    if (err) {
      // It was handed over and is proven never to land: that proof is a block that used its nonce. One that never left this machine left the nonce free.
      if (thrown instanceof Pending && nextNonce !== undefined) nextNonce += 1;
      throw approvedHere ? withNote(err, await resetAllowance({ force: true }), err instanceof Refused ? "The swap was not signed." : "The swap did not go through.") : err;
    }
  }
  if (nextNonce !== undefined) nextNonce += 1; // the swap used it, whatever its outcome
  if (receipt.status !== "success") {
    try {
      receipt = await revertFailed(entry, receipt, c, { chain });
    } catch (err) {
      throw approvedHere ? withNote(err, await resetAllowance({ force: true }), "The swap was signed and reverted onchain.") : err;
    }
  }

  // --- the receipt: what actually arrived
  const warnings = [];
  const measured = await measureOutput({ plan, receipt, c });
  const outUnits = measured?.units ?? null;
  // ERC-20: exact, from the receipt's Transfer logs. ETH: exact, from the router's Swapped event; only when that is
  // missing, the balance change with the receipt's gas and L1 fee added back (close, but it can read slightly low).
  const outBasis = measured?.basis ?? null;
  if (outUnits === null) warnings.push("could not read the amount received from the receipt");
  else if (outUnits < plan.min_out) warnings.push(`received ${display(outUnits, plan.token_out)} ${plan.to}, below the minimum of ${display(plan.min_out, plan.token_out)}`);
  record({
    id: entry.id,
    status: "confirmed",
    tx: receipt.transactionHash,
    amount_out: outUnits === null ? null : display(outUnits, plan.token_out),
    amount_out_units: outUnits === null ? null : outUnits.toString(),
    amount_out_basis: outUnits === null ? null : outBasis,
    route_id: plan.route_id,
    receipt_url: plan.receipt_url,
    ...(approveTx ? { approve_tx: approveTx } : {}),
    // Beside what the owner was told before the trade, never in its place (a later line of a row replaces the field).
    ...(warnings.length ? { warnings: [...(deps.warnings ?? []), ...warnings.map((message) => ({ code: "receipt_note", severity: "caution", message }))] } : {}),
  });

  let allowance = null;
  if (approvedHere) {
    allowance = await resetAllowance({ block: receipt.blockNumber }); // none_left in the normal case; resets what the router did not spend
    if (allowance.state === "left_open") warnings.push(`an approval of ${plan.from} to the router is still open: ${allowance.error}`);
    if (allowance.unseen) warnings.push(allowance.unseen);
  }
  return {
    tx: receipt.transactionHash,
    explorer: explorerOf(receipt.transactionHash),
    ...(approveZeroTx ? { approve_zero_tx: approveZeroTx } : {}),
    approve_tx: approveTx,
    route_id: plan.route_id,
    receipt_url: plan.receipt_url,
    sold: { asset: plan.from, amount: display(plan.amount_in, plan.token_in) },
    received: outUnits === null ? null : { asset: plan.to, amount: display(outUnits, plan.token_out), basis: outBasis },
    minimum: { asset: plan.to, amount: display(plan.min_out, plan.token_out) },
    usd: unpriced ? null : usd,
    sato_fee: { bps: plan.fee.bps, recipient: plan.fee.recipient, side: plan.fee.side ?? "in" },
    allowance: allowance?.state ?? null,
    warnings,
  };
}
