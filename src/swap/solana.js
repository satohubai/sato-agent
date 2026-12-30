// Swaps on Solana: USDC <-> SOL through Jupiter, built here, checked here,
// signed here.
//
// Sato Hub does not hand back a Solana transaction (its Jupiter adapter never
// calls /swap), so this kit builds one through Jupiter's public API and treats
// what comes back as untrusted bytes:
//
//   plan     quote + build (Jupiter), with the Sato fee disclosed in the plan
//   verify   decode the transaction, resolve its address lookup tables from the
//            chain, check every instruction (Jupiter's own route instruction
//            included: the minimum output, slippage, fee and accounts are read out
//            of its data), then simulate it, compare the agent's balances before and
//            after, and read the agent's token accounts back. Nothing passes on
//            Jupiter's say-so.
//   execute  the same order of operations as `sendUsdc` in ../solana.js: reserve
//            against the limits, sign, record the signature, broadcast, poll.
//            A transaction that may have gone out is never re-signed or retried.
//
// Scope: any two different assets among native SOL (Jupiter wraps and unwraps it),
// USDC, and any SPL or Token-2022 mint. Sato Hub's fee is taken on the USDC or SOL
// side, the two assets it has a pinned account for, never in another token: a swap of
// one token for another carries no fee, and the owner is told so.
// A long-tail mint is read from the chain (never from a
// resolver): its token program, decimals, authorities and Token-2022 extensions. A mint
// that cannot be sold at all is refused; one whose issuer holds a power over the agent's
// tokens (permanent delegate, transfer hook) is flagged on each trade, and the owner chooses (./warnings.js).
// Every network dependency is injectable, so the tests run offline against
// recorded mainnet responses.

import {
  address,
  decompileTransactionMessage,
  fetchAddressesForLookupTables,
  getAddressDecoder,
  getAddressEncoder,
  getBase64Encoder,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  getProgramDerivedAddress,
  getSignatureFromTransaction,
  getTransactionDecoder,
  isAddress,
  isSignerRole,
} from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS, findAssociatedTokenPda } from "@solana-program/token";
import { loadPolicy } from "../policy.js";
import { release, reserve } from "../ledger.js";
import { assertJobMinimum, requestIdFor } from "../jobs.js";
import { Refused } from "../errors.js";
import { usdcUnits, unitsToUsd } from "../amount.js";
import { activeAddress } from "../wallet.js";
import { holdOpen, signSolanaTx, solanaAdapter } from "../signers/sign.js";
import { kitUpdateCommand } from "../text.js";
import { userAgent } from "../version.js";
import { TOKEN_2022_PROGRAM, USDC_MINT, broadcastAndConfirm, expiryCeiling, rpc as defaultRpc } from "../solana.js";
import { isWrappedBtcId, wrappedBtcById, wrappedBtcByName, wrappedBtcNameRefusal } from "../chains.js";
import { FEE_CEILING_BPS, PUBLISHED_FEE_BPS, pairTier } from "./fee-tier.js";
import { finding, severityOf } from "./warnings.js";

/** Same 20 s guard as ../solana.js, but the timer is cleared once the call settles (a swap makes many calls). */
const withTimeout = (p, ms = 20_000) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Solana RPC timed out after ${ms} ms`)), ms);
    Promise.resolve(p).then(
      (v) => (clearTimeout(timer), resolve(v)),
      (e) => (clearTimeout(timer), reject(e)),
    );
  });

// ---------------------------------------------------------------- constants

/** Wrapped SOL. Native SOL is wrapped and unwrapped by Jupiter (`wrapAndUnwrapSol`). */
export const WSOL_MINT = "So11111111111111111111111111111111111111112";

/** Jupiter's public Swap API. Keyless is ~0.5 requests per second; lite-api.jup.ag is being phased out. */
export const JUPITER_API = "https://api.jup.ag/swap/v1";

// Sato's Jupiter referral TOKEN accounts (not the referral account itself): Jupiter
// pays the platform fee into the one whose mint is the swap's input mint.
//   seeds   ["referral_ata", referral_account, mint]
//   program REFER4ZgmyYx9c6He5XfaTMiGfdLwRnkV4RPp9t9iF3
//   referral account GwRkq9EBWwcLNbFzYYGSKkgoBYo4grLvCV67dHoEZ4ZB
// Sources: Sato Hub app `lib/route/jupiterReferral.ts` (derivation) and
// `docs/REVENUE-SETUP.md:42` (USDC = FMEX...4LGo, "confirmed on mainnet"). The
// wSOL address was derived with exactly that rule on 2026-10-09 and read back from
// mainnet: an initialised SPL token account, mint wSOL (test/swap-solana.test.js
// re-derives both offline). A fee account is never taken from a response.
export const SATO_REFERRAL_ACCOUNT = "GwRkq9EBWwcLNbFzYYGSKkgoBYo4grLvCV67dHoEZ4ZB";
export const SATO_FEE_ACCOUNTS = Object.freeze({
  [USDC_MINT]: "FMEXEnUt2fxKkZewdWq5PKebLw4vs1ddyayJjKap4LGo",
  [WSOL_MINT]: "HnyyFHhp3LQ6VfRn1AhPHSwboYYQa1HT7REaMfzsA8gx",
});
/**
 * The kit builds this transaction itself, and never asks Jupiter for a platform fee above this, whatever Sato Hub's answer says:
 * 1% (src/swap/fee-tier.js). A fee above the pair's published rate, up to here, is a warning (./run.js).
 */
export const FEE_BPS_MAX = FEE_CEILING_BPS;
/** How many times a token swap is re-quoted around venues that cannot be built with shared accounts. */
const MAX_UNBUILDABLE_ROUNDS = 3;
/** How many times, over all the plans of one swap, a sale or a buy in the plain form is quoted again for a route the agent's own accounts can carry. */
const MAX_OWN_ROUTE_REQUOTES = 2;
/** Jupiter's `maxAccounts` for a small route, the last of those: fewer accounts, so fewer hops. It can pay a little less (up to 0.3% seen, 2026-12-27). */
const SMALL_ROUTE_ACCOUNTS = 30;
/**
 * How much worse than the quote that fell short a route around its venues may be quoted (basis points). Past this the venues are not
 * worth avoiding (a thin pool is what is left), and the fresh quote is the plain one.
 */
const SHORT_ROUTE_MAX_WORSE_BPS = 200n;
/** Jupiter's answer when a route's AMM cannot be built with shared accounts (HTTP 400; read the same under a 404 or 410, see jupiter_retired). */
const SHARED_NOT_SUPPORTED = /HTTP (?:400|404|410):.*not supported with shared accounts/i;
/** Jupiter's answer when a quote finds no route at all. */
const NO_ROUTE = /HTTP (?:400|404|410):.*(NO_ROUTES_FOUND|ROUTE_NOT_FOUND|COULD_NOT_FIND_ANY_ROUTE|No routes found)/i;
/** What to do about a route through a venue this version cannot check: a newer version may know it, and routes change by themselves. */
const UPDATE_OR_LATER = "Please update Sato Agent to the latest version, then send this same swap again. If you already have it, try again later.";
/** Order-book venues (Jupiter's labels): what it cannot build with shared accounts, so the first to leave out. */
const ORDER_BOOK_VENUES = /^(Manifest|Hadron|Phoenix|OpenBook( V2)?|Openbook( V2)?)$/i;
/** An Error with a rule id, so the last-outcome note (src/last-outcome.js) can say why a swap stopped. */
const coded = (code, message) => Object.assign(new Error(message), { code });

/** The waits before a read the Solana RPC answered 429 ("too many requests") is asked again. After these it is an error. */
const RPC_RETRY_WAITS_MS = Object.freeze([1_000, 3_000]);
/** An RPC's "too many requests", as @solana/kit reports it ("HTTP error (429): Too Many Requests"). */
const isRateLimit = (err) => err?.context?.statusCode === 429 || /\bHTTP error \(429\)|too many requests/i.test(String(err?.message));

/** The one wait before a read is asked again when the RPC could not be reached or answered 5xx. */
const RPC_OUTAGE_WAIT_MS = 1_000;
/** The most one swap waits, over all its reads together, before asking the Solana RPC again (`deps.rpcWait`, set by src/swap/run.js). */
export const RPC_WAIT_PER_SWAP_MS = 15_000;
/** The RPC could not be reached (fetch failed, a dropped connection), answered 5xx, or says its node is behind (JSON-RPC -32005). */
const isOutage = (err) =>
  err?.context?.statusCode >= 500 || err?.context?.__code === -32005 || /\bHTTP error \(5\d\d\)|fetch failed|socket|ECONNRE|ENOTFOUND|EAI_AGAIN|ETIMEDOUT/i.test(`${err?.message} ${err?.cause?.code ?? ""}`);
/** No answer inside this kit's own time limit (`withTimeout`). Not asked again: another 20 s of waiting is worse than stopping. */
const isTimedOut = (err) => /^Solana RPC timed out after/.test(String(err?.message));

/**
 * One request to the Solana RPC that signs and sends nothing (`read()` returns the promise). It is asked again after 429 (at most
 * RPC_RETRY_WAITS_MS.length times) and after an outage (once), so one request adds at most 5 s of waiting, and one swap at most
 * RPC_WAIT_PER_SWAP_MS when `deps.rpcWait` ({ left }) is shared by its reads. Then the RPC's own error is thrown. `deps.sleep`: tests.
 */
async function askSolanaRpc(read, deps = {}) {
  const sleep = deps.sleep ?? ((ms) => new Promise((res) => setTimeout(res, ms)));
  let limits = 0;
  let outages = 0;
  for (;;) {
    try {
      return await withTimeout(read());
    } catch (err) {
      const wait = isRateLimit(err) ? RPC_RETRY_WAITS_MS[limits++] : isOutage(err) && outages++ === 0 ? RPC_OUTAGE_WAIT_MS : undefined;
      if (wait === undefined || (deps.rpcWait && deps.rpcWait.left < wait)) throw err;
      if (deps.rpcWait) deps.rpcWait.left -= wait;
      await sleep(wait);
    }
  }
}

/** The rule id and the sentence for an RPC that limits, or that cannot be reached. `why` says what was not read, and that nothing was signed. */
function rpcStop(err, why) {
  const own = "the owner can set another Solana RPC in SATO_AGENT_SOLANA_RPC";
  if (isRateLimit(err)) return ["solana_swap.rpc_rate_limited", `${why}. The Solana server is limiting how often it answers: wait a minute and try again, or ${own}`];
  return ["solana_swap.rpc_unavailable", `${why}. The Solana server did not give a usable answer: try again in a moment; if it keeps failing, ${own}`];
}
const rpcWords = (err) => String(err?.message).slice(0, 160);

/**
 * One read from the Solana RPC (askSolanaRpc). The error carries a rule id, so the outcome note says why the kit stopped.
 * `failed(why)` gives its sentence, which has to say that nothing was signed.
 */
export async function readSolanaRpc(read, failed, deps = {}) {
  try {
    return await askSolanaRpc(read, deps);
  } catch (err) {
    throw coded(...rpcStop(err, failed(rpcWords(err))));
  }
}

/**
 * The same for the reads verification makes, which stops with Refused. An RPC that limits or cannot be reached is named as that;
 * any other failure is an answer about the transaction, and stops under the rule it always had (`other(why)` gives the refusal).
 */
async function readForVerify(read, failed, other, deps) {
  try {
    return await askSolanaRpc(read, deps);
  } catch (err) {
    const why = rpcWords(err);
    throw new Refused([isRateLimit(err) || isOutage(err) || isTimedOut(err) ? refuse(...rpcStop(err, failed(why))) : other(why)]);
  }
}

export const JUPITER_PROGRAM = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
const ASSOCIATED_TOKEN_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

/**
 * Top-level programs a swap transaction may call. Sources: Jupiter v6 id and the
 * rest from SWAP-CONTRACT section 3.5 (Jupiter docs and mainnet checks), and the
 * Token-2022 id from @solana-program/token-2022 (the older id in v0.1.0 was wrong).
 * There is NO Referral program here on purpose: the fee is a Jupiter-internal
 * transfer, so a top-level call to it is refused. CPI programs (the AMMs) are not
 * visible statically; the simulation covers what they do to the agent's balances.
 */
export const SWAP_PROGRAM_ALLOWLIST = Object.freeze({
  [JUPITER_PROGRAM]: "Jupiter v6",
  [TOKEN_PROGRAM_ADDRESS]: "Token",
  [TOKEN_2022_PROGRAM]: "Token-2022",
  [ASSOCIATED_TOKEN_PROGRAM]: "Associated Token",
  [SYSTEM_PROGRAM]: "System",
  [COMPUTE_BUDGET_PROGRAM]: "ComputeBudget",
});

/**
 * The most the priority fee may cost: 100,000 lamports (0.0001 SOL, about a cent
 * and about 20x the 5,000-lamport base fee). Enough for Jupiter's "high" level to
 * land in normal conditions, small enough that a bad response cannot make a swap
 * expensive. Passed to Jupiter as `maxLamports` AND re-checked on the decoded
 * transaction, because Jupiter's reply is not trusted.
 */
export const PRIORITY_MAX_LAMPORTS = 100_000;
const BASE_FEE_LAMPORTS = 5_000n;
/** Rent of one 165-byte token account. A swap into USDC may create the agent's USDC account. */
const TOKEN_ACCOUNT_RENT = 2_039_280n;
/**
 * The most that counts of the SOL a token swap puts into accounts it creates (682,375 lamports seen on a wallet's first pump.fun
 * trade, 2026-12-27): as paid out by the pool in a sale for SOL, as a one-time cost to the wallet in a sale for USDC and in a buy.
 */
export const MAX_VENUE_RENT_LAMPORTS = TOKEN_ACCOUNT_RENT;
/**
 * Rent-exempt minimum = (128 + account bytes) x 3,480 lamports per byte-year x 2 years. That was the rate until 2026;
 * mainnet now charges 2,540 per byte-year (a 182-byte Token-2022 account held 1,574,800 lamports on 2026-10-09), so this
 * is a ceiling that real accounts sit under. If the rate ever rose, the check would refuse rather than pay it.
 */
const RENT_LAMPORTS_PER_BYTE_YEAR = 3_480n;
/** A new account for the long-tail token holds at most the rent-exempt minimum for this many bytes (a Token-2022 account with extensions is a little over 165). */
const MAX_TAIL_ACCOUNT_BYTES = 512n;
/**
 * Everything beyond `amount_in` that a swap may take from the agent's SOL: the
 * network fee (base + priority cap) plus rent for up to two new token accounts.
 * Documented cap for the SOL-input outflow check, and the most SOL in all that a token swap with a one-time
 * cost may take (a sale for USDC, or a buy; in a buy with SOL the SOL it swaps comes on top).
 */
export const SOL_OVERHEAD_CAP_LAMPORTS = BASE_FEE_LAMPORTS + BigInt(PRIORITY_MAX_LAMPORTS) + 2n * TOKEN_ACCOUNT_RENT;

/**
 * A built transaction older than this is rebuilt, never signed: its blockhash is on a
 * clock (about 60-90 s). Right before signing the RPC is also asked whether the
 * transaction's own blockhash is still valid (`isBlockhashValid`); Jupiter's
 * `lastValidBlockHeight` field is never relied on.
 */
export const PLAN_MAX_AGE_MS = 25_000;
export const SLIPPAGE_BPS_DEFAULT = 50;
export const SLIPPAGE_BPS_MAX = 9_999; // any figure under 100%: how much is too much is the owner's to say, and a high one is flagged (run.js)
const HTTP_TIMEOUT_MS = 20_000;
const JUPITER_MIN_GAP_MS = 2_100; // keyless is 0.5 RPS
/** The waits before Jupiter is asked again after a 429 ("too many requests") that does not say how long to wait. Each gets up to a fifth more, so that several agents do not all ask again at once. */
const JUPITER_RETRY_WAITS_MS = Object.freeze([3_000, 5_000, 8_000, 12_000]);
/** The most one swap waits, over all its requests together, for Jupiter to answer again (`deps.jupiterWait`, set by ./run.js). */
export const JUPITER_WAIT_PER_SWAP_MS = 30_000;

const SYMBOLS = {
  USDC: { symbol: "USDC", mint: USDC_MINT, decimals: 6 },
  SOL: { symbol: "SOL", mint: WSOL_MINT, decimals: 9 },
};
const MINT_SYMBOL = { [USDC_MINT]: "USDC", [WSOL_MINT]: "SOL" };

/** A token bought with USDC or SOL, on Solana. Takes an approval intent. */
export const isTokenBuy = ({ chain, from_id: from, to_id: to }) => chain === "solana" && Boolean(MINT_SYMBOL[from]) && !MINT_SYMBOL[to];
/** One token swapped for another on Solana, neither side USDC or SOL. Takes an approval intent. */
export const isTokenPair = ({ chain, from_id: from, to_id: to }) => chain === "solana" && !MINT_SYMBOL[from] && !MINT_SYMBOL[to];
/**
 * The swaps that may pay a one-time cost in SOL (`venueAllowance`), on Solana: a token sold for USDC, a token bought, and one token
 * swapped for another. Takes an approval intent.
 */
export const mayCostOnce = (intent) => isTokenBuy(intent) || isTokenPair(intent) || (intent.chain === "solana" && intent.to_id === USDC_MINT && !MINT_SYMBOL[intent.from_id]);

/** A plan whose blockhash is too old (or about to be) to sign. Nothing was reserved or signed. Its rule id reaches the outcome note when the rebuilt plan is stale too. */
export class PlanStale extends Error {
  code = "solana_swap.plan_stale";
}

// ---------------------------------------------------------------- small helpers

const big = (x) => BigInt(typeof x === "number" ? Math.trunc(x) : (x ?? 0));
const jsonSafe = (v) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));
const refuse = (rule, message) => ({ rule, message });

/** A plain decimal SOL amount, at most 9 places, positive; never rounded. */
export function solLamports(amount) {
  const s = String(amount);
  const [whole, frac = ""] = s.split(".");
  if (!/^\d+$/.test(whole) || !/^\d*$/.test(frac) || s.endsWith(".") || frac.length > 9) {
    throw coded("solana_swap.bad_amount", `not a SOL amount: "${amount}" (a plain number with at most 9 decimals, like 0.05)`);
  }
  const units = BigInt(whole) * 1_000_000_000n + BigInt(frac.padEnd(9, "0"));
  if (units <= 0n) throw coded("solana_swap.bad_amount", `not a positive SOL amount: "${amount}"`);
  return units;
}

export function formatUnits(units, decimals) {
  const u = big(units);
  const base = 10n ** BigInt(decimals);
  const frac = (u % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${u / base}${frac ? "." + frac : ""}`;
}

/** A plain decimal amount of a token with `decimals` places, positive, at most a u64; never rounded. */
export function tokenUnits(amount, decimals, label = "token") {
  const s = String(amount);
  const [whole, frac = ""] = s.split(".");
  if (!/^\d+$/.test(whole) || !/^\d*$/.test(frac) || s.endsWith(".") || frac.length > decimals) {
    throw coded("solana_swap.bad_amount", `not a ${label} amount: "${amount}" (a plain number with at most ${decimals} decimals)`);
  }
  const units = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
  if (units <= 0n) throw coded("solana_swap.bad_amount", `not a positive ${label} amount: "${amount}"`);
  if (units >= 2n ** 64n) throw coded("solana_swap.bad_amount", `${label} amount "${amount}" is too large to count exactly`);
  return units;
}

const shortMint = (m) => `${String(m).slice(0, 4)}...${String(m).slice(-4)}`;

// ---------------------------------------------------------------- tokens: any SPL or Token-2022 mint
//
// A mint other than USDC and SOL is read from the chain, never from a resolver or from
// anything a response says: the program that owns it (Token or Token-2022), its
// decimals, its mint and freeze authority and, for Token-2022, its extensions. What the
// kit refuses is mechanical: an extension that stops the token being sold, or that the
// kit cannot read. An issuer power (permanent delegate, transfer hook) is listed in
// `confirm`: the trade goes ahead only with the owner's approval. What it only reports (freeze authority,
// mint authority, a transfer fee, metadata) is for the owner to weigh, in plain words.
//
// Layouts: spl-token `Mint` (82 bytes: mint_authority COption<Pubkey> 0..36, supply u64
// 36, decimals u8 44, is_initialized u8 45, freeze_authority COption<Pubkey> 46..82).
// Token-2022 pads to 165, then one account-type byte (1 = Mint) and a TLV list of
// { type u16, length u16, data }. Extension numbers and sizes are spl-token-2022's
// ExtensionType, cross-checked against the lengths of real mints on 2026-10-09.

const TOKEN_2022_EXTENSIONS = Object.freeze({
  1: "TransferFeeConfig", 2: "TransferFeeAmount", 3: "MintCloseAuthority", 4: "ConfidentialTransferMint", 5: "ConfidentialTransferAccount",
  6: "DefaultAccountState", 7: "ImmutableOwner", 8: "MemoTransfer", 9: "NonTransferable", 10: "InterestBearingConfig", 11: "CpiGuard",
  12: "PermanentDelegate", 13: "NonTransferableAccount", 14: "TransferHook", 15: "TransferHookAccount", 16: "ConfidentialTransferFeeConfig",
  17: "ConfidentialTransferFeeAmount", 18: "MetadataPointer", 19: "TokenMetadata", 20: "GroupPointer", 21: "TokenGroup", 22: "GroupMemberPointer",
  23: "TokenGroupMember", 24: "ConfidentialMintBurn", 25: "ScaledUiAmountConfig", 26: "PausableConfig", 27: "PausableAccount",
});
/** Fixed data sizes of the mint extensions the kit reads (TokenMetadata is variable). A known extension of another size is unreadable. */
const EXTENSION_SIZE = { TransferFeeConfig: 108, MintCloseAuthority: 32, ConfidentialTransferMint: 65, DefaultAccountState: 1, NonTransferable: 0, InterestBearingConfig: 52, PermanentDelegate: 32, TransferHook: 64, ConfidentialTransferFeeConfig: 129, MetadataPointer: 64, GroupPointer: 64, TokenGroup: 80, GroupMemberPointer: 64, TokenGroupMember: 72, ConfidentialMintBurn: 196, ScaledUiAmountConfig: 56, PausableConfig: 33 };

/** A Token-2022 transfer fee above this (basis points) stops the trade for the owner's approval. */
export const TRANSFER_FEE_CONFIRM_BPS = 300;

/**
 * What the kit does with each Token-2022 mint extension. `refuse`: the swap is not built,
 * with the reason shown to the owner. `confirm` (owner decision, 2026-10-09): the swap is built, and the
 * orchestrator (src/swap/run.js) stops it for the owner's approval of that exact trade even in auto mode;
 * `why` is the plain sentence the owner is shown. `report`: allowed, and told to the owner.
 * An extension this table does not know is refused (a newer one could do anything).
 */
export const TOKEN_2022_EXTENSION_POLICY = Object.freeze({
  confirm: Object.freeze({
    PermanentDelegate: "the issuer can move or burn this token in your wallet",
    TransferHook: "the issuer's program runs on every transfer and can block a sale",
    // Owner decision (2026-10-09): issuer-power tokens, PYUSD included, are allowed with per-trade confirmation. A plain
    // (non-confidential) transfer works on these mints, and a swap only moves plain balances.
    ConfidentialTransferMint: "confidential transfers are enabled on this token; plain transfers still work, but the issuer can configure accounts for private balances",
    ConfidentialTransferFeeConfig: "confidential transfers with a fee are enabled on this token; plain transfers still work, but the issuer can configure accounts for private balances",
  }),
  refuse: Object.freeze({
    NonTransferable: "this mint cannot be transferred, so it cannot be sold or swapped",
    ConfidentialMintBurn: "this mint hides its supply changes behind confidential mint and burn, which this kit does not read",
  }),
  report: Object.freeze(["TransferFeeConfig", "MintCloseAuthority", "InterestBearingConfig", "ScaledUiAmountConfig", "PausableConfig", "MetadataPointer", "TokenMetadata", "GroupPointer", "TokenGroup", "GroupMemberPointer", "TokenGroupMember", "DefaultAccountState"]),
});

function readOptPubkey(raw, at) {
  return raw.subarray(at, at + 32).every((b) => b === 0) ? null : getAddressDecoder().decode(raw.subarray(at, at + 32));
}
function readCOption(raw, at) {
  const tag = raw.readUInt32LE(at);
  if (tag !== 0 && tag !== 1) throw new Error("a malformed optional field");
  return tag === 0 ? null : getAddressDecoder().decode(raw.subarray(at + 4, at + 36));
}

/** One mint extension's data, read for the owner (not trusted for anything else). */
function readExtension(name, data) {
  switch (name) {
    case "TransferFeeConfig": {
      const fee = (at) => ({ epoch: data.readBigUInt64LE(at).toString(), maximum_fee: data.readBigUInt64LE(at + 8).toString(), bps: data.readUInt16LE(at + 16) });
      const older = fee(72);
      const newer = fee(90);
      return {
        older, newer,
        // The fee that applies depends on the epoch; the higher of the two is the one reported, so the owner is never shown less than may be charged.
        bps: Math.max(older.bps, newer.bps),
        maximum_fee: (BigInt(older.maximum_fee) > BigInt(newer.maximum_fee) ? older : newer).maximum_fee,
        config_authority: readOptPubkey(data, 0),
        withdraw_authority: readOptPubkey(data, 32),
      };
    }
    case "DefaultAccountState":
      return { state: data[0] === 2 ? "frozen" : data[0] === 1 ? "initialized" : "uninitialized" };
    case "PermanentDelegate":
      return { delegate: readOptPubkey(data, 0) };
    case "TransferHook":
      return { authority: readOptPubkey(data, 0), program_id: readOptPubkey(data, 32) };
    case "MintCloseAuthority":
      return { close_authority: readOptPubkey(data, 0) };
    case "PausableConfig":
      return { authority: readOptPubkey(data, 0), paused: data[32] === 1 };
    case "MetadataPointer":
      return { authority: readOptPubkey(data, 0), metadata_address: readOptPubkey(data, 32) };
    default:
      return {};
  }
}

/** What to pass instead of an address that is not a mint. */
const PASS_THE_MINT = "Pass the token's mint address instead: the \"Token\" or \"Mint\" address on Solscan, the \"CA\" on DexScreener or Birdeye (not the pair address in the page's link), or the address that usually ends in \"pump\" on pump.fun; or pass USDC or SOL";
/** Owners of accounts often passed in place of a mint, named in the refusal (program ids, public). */
const NOT_A_MINT_OWNERS = Object.freeze({
  "11111111111111111111111111111111": "a wallet, not a token",
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P": "a pump.fun bonding curve, not the token",
  pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA: "a PumpSwap pool, not the token",
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8": "a Raydium pool, not the token",
  CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: "a Raydium pool, not the token",
  CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C: "a Raydium pool, not the token",
  whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc: "an Orca pool, not the token",
  LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo: "a Meteora pool, not the token",
  Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB: "a Meteora pool, not the token",
});

/**
 * Parse a mint account (an RPC `getAccountInfo` entry, base64) into the facts the kit
 * needs. Throws Refused when it is not a readable, initialised mint.
 */
export function parseMintAccount(entry, mint) {
  // Telemetry (2026-11, v0.6.2): most of these were an address that is not the token itself, so the refusal says what to pass.
  const unreadable = (why) => new Refused([refuse("solana_swap.token_not_a_mint", `${mint} is ${why}; the kit swaps SPL and Token-2022 mints only. ${PASS_THE_MINT}`)]);
  if (!entry) throw unreadable("not an account on Solana (nothing exists at that address)");
  const program = entry.owner;
  if (program !== TOKEN_PROGRAM_ADDRESS && program !== TOKEN_2022_PROGRAM) throw unreadable(`not a token mint (its account is owned by ${program}${NOT_A_MINT_OWNERS[program] ? `: ${NOT_A_MINT_OWNERS[program]}` : ""})`);
  const raw = Buffer.from(String(entry.data?.[0] ?? ""), "base64");
  if (raw.length < 82) throw unreadable("not a token mint (the account is too short)");
  if (program === TOKEN_PROGRAM_ADDRESS && raw.length !== 82) throw unreadable(`not a token mint (${raw.length === 165 ? "it is a token account: one wallet's balance of a token, not the token itself" : "it is a token account or something else"})`);
  if (raw[45] !== 1) throw unreadable("a mint that was never initialised");
  let mintAuthority;
  let freezeAuthority;
  try {
    mintAuthority = readCOption(raw, 0);
    freezeAuthority = readCOption(raw, 46);
  } catch {
    throw unreadable("a mint with a malformed authority field");
  }
  const extensions = [];
  const details = {};
  const refusals = [];
  const notes = [];
  if (program === TOKEN_2022_PROGRAM && raw.length > 82) {
    if (raw.length <= 166 || raw[165] !== 1) throw unreadable("not a token mint (a Token-2022 account that is not a mint)");
    let pos = 166;
    while (pos + 4 <= raw.length) {
      const type = raw.readUInt16LE(pos);
      const len = raw.readUInt16LE(pos + 2);
      if (type === 0 && len === 0) break;
      if (pos + 4 + len > raw.length) throw unreadable("a mint with a malformed extension list");
      const name = TOKEN_2022_EXTENSIONS[type] ?? `Unknown(${type})`;
      const data = raw.subarray(pos + 4, pos + 4 + len);
      pos += 4 + len;
      if (extensions.includes(name)) throw unreadable(`a mint that lists the ${name} extension twice`);
      extensions.push(name);
      if (!(type in TOKEN_2022_EXTENSIONS)) {
        refusals.push(refuse("solana_swap.token_extension_refused", `the mint has a Token-2022 extension this kit does not know (type ${type}); a newer extension could do anything to the agent's tokens`));
        continue;
      }
      if (name in EXTENSION_SIZE && EXTENSION_SIZE[name] !== len) throw unreadable(`a mint whose ${name} extension is ${len} bytes, not the ${EXTENSION_SIZE[name]} this kit expects`);
      details[name] = readExtension(name, data);
    }
  }
  // Issuer powers: not refused. The mint is described and each trade of it is flagged (run.js); the owner chooses.
  const confirm = [];
  for (const name of extensions) {
    const why = TOKEN_2022_EXTENSION_POLICY.refuse[name];
    if (why) refusals.push(refuse("solana_swap.token_extension_refused", `the mint has the Token-2022 ${name} extension: ${why}`));
    const confirmWhy = TOKEN_2022_EXTENSION_POLICY.confirm[name];
    if (confirmWhy) confirm.push({ extension: name, why: confirmWhy });
  }
  if (details.DefaultAccountState?.state === "frozen") {
    refusals.push(refuse("solana_swap.token_extension_refused", "the mint has the Token-2022 DefaultAccountState extension set to frozen: every new account for it starts frozen, so the agent could not sell what it buys"));
  }
  if (details.PausableConfig?.paused) {
    refusals.push(refuse("solana_swap.token_extension_refused", "the mint has the Token-2022 PausableConfig extension and is paused right now: transfers of it are stopped"));
  }

  // Reported to the owner, in plain words (no verdict).
  for (const c of confirm) notes.push(`This mint has the Token-2022 ${c.extension} extension: ${c.why}. Each trade of it is flagged to the owner.`);
  // Powers that can stop a sale, or make it return less, are not extensions of the table above but are flagged the same way
  // on each trade (they apply whatever slippage the owner's cap allows). `code` is what an approval binds; a quantity is
  // bound in a band ("…_upto_5pct"), rounded up, so approving a 4% fee never approves a 40% one.
  if (freezeAuthority) confirm.push({ extension: "FreezeAuthority", code: "freeze_authority_set", why: "a freeze authority is set: it can freeze this wallet's account for the token, and a frozen account cannot sell" });
  if (details.PausableConfig) confirm.push({ extension: "PausableConfig", code: "transfers_pausable", why: "transfers of this token can be paused by its authority, and while they are paused it cannot be sold" });
  if (details.TransferFeeConfig && details.TransferFeeConfig.bps > TRANSFER_FEE_CONFIRM_BPS) {
    const bps = details.TransferFeeConfig.bps;
    confirm.push({ extension: "TransferFeeConfig", code: `transfer_fee_upto_${Math.ceil(bps / 100)}pct`, why: `the token takes a ${bps / 100}% fee on every transfer, so a sale returns less than the quote suggests` });
  }
  if (freezeAuthority) notes.push(`A freeze authority is set (${freezeAuthority}): it can freeze the agent's account for this token, and a frozen account cannot sell.`);
  else notes.push("No freeze authority is set on this mint.");
  if (mintAuthority) notes.push(`A mint authority is set (${mintAuthority}): it can create more of this token.`);
  else notes.push("No mint authority is set on this mint (no more can be created).");
  const tf = details.TransferFeeConfig;
  if (tf) {
    notes.push(`This Token-2022 mint charges a transfer fee of ${tf.bps / 100}% (${tf.bps} bps; at most ${tf.maximum_fee} base units per transfer) on every transfer of it, so a buy delivers less than the swap output and a sale sends less than it appears to.${tf.config_authority ? ` The fee can be changed by ${tf.config_authority}.` : ""} Quotes for such a token are less exact: a swap can miss its minimum at a tight slippage limit (seen on 2026-10-09 at 0.5%), and if it does the transaction fails and nothing is swapped.`);
  }
  if (details.PausableConfig) notes.push(`Transfers of this mint can be paused by ${details.PausableConfig.authority ?? "its authority"}.`);
  if (details.MintCloseAuthority?.close_authority) notes.push(`The mint can be closed by ${details.MintCloseAuthority.close_authority}.`);
  if (extensions.includes("InterestBearingConfig") || extensions.includes("ScaledUiAmountConfig")) notes.push("The balance shown by wallets for this mint is scaled or interest-adjusted; the swap works in the raw base units.");
  if (extensions.includes("MetadataPointer") || extensions.includes("TokenMetadata")) notes.push("The mint carries its own metadata (name, symbol, link), which is whatever its creator wrote.");

  return {
    mint,
    program,
    program_name: program === TOKEN_2022_PROGRAM ? "Token-2022" : "Token",
    decimals: raw[44],
    supply: raw.readBigUInt64LE(36).toString(),
    mint_authority: mintAuthority,
    freeze_authority: freezeAuthority,
    extensions,
    extension_details: details,
    transfer_fee: tf ? { bps: tf.bps, maximum_fee: tf.maximum_fee, older: tf.older, newer: tf.newer, config_authority: tf.config_authority } : null,
    symbol: null,
    major: null,
    onchain: true,
    confirm,
    notes,
    refusals,
  };
}

const majorToken = (s) => ({
  mint: s.mint, symbol: s.symbol, major: s.symbol, decimals: s.decimals, program: TOKEN_PROGRAM_ADDRESS, program_name: "Token",
  extensions: [], extension_details: {}, transfer_fee: null, onchain: false, confirm: [], notes: [], refusals: [],
});

/**
 * Resolve `USDC`, `SOL` or a base58 mint to what the kit needs to swap it:
 *   { mint, decimals, program, mint_authority, freeze_authority, extensions, major, ... }
 * USDC and SOL are pinned in the kit (SOL is the wrapped-SOL mint, wrapped and unwrapped
 * by Jupiter): `major` is "USDC" or "SOL", and nothing is read from the chain. Any other
 * mint is read from the chain through `deps.rpc` (one getAccountInfo, asked again only on a 429): `major` is null, `program` is the
 * Token or Token-2022 program that owns it, and `extensions` are the Token-2022 extension names
 * (details in `extension_details`, a transfer fee also in `transfer_fee`). `notes` are plain-word
 * lines for the owner; `confirm` is `[{ extension, why }]` for each issuer power the owner must approve per trade;
 * `refusals` is empty unless the mint cannot be traded
 * (`assertSolanaTokenTradable` throws them). It throws Refused (`solana_swap.token_not_a_mint`)
 * when the address is not a readable mint, an Error for something that is not an address, and an Error coded
 * `solana_swap.rpc_rate_limited` or `solana_swap.rpc_unavailable` when the chain could not be read.
 */
export async function resolveSolanaToken(mintOrSymbol, deps = {}) {
  let raw = String(mintOrSymbol ?? "").trim();
  const sym = SYMBOLS[raw.toUpperCase()] ?? Object.values(SYMBOLS).find((s) => s.mint === raw);
  if (sym) return majorToken(sym);
  // The pinned cbBTC, by name (BTC or cbBTC) or by its mint. Another wrapped-BTC name (WBTC) is a different token on Solana.
  const byName = wrappedBtcByName("solana", raw);
  if (byName && !byName.pin) throw coded("solana_swap.unknown_token", wrappedBtcNameRefusal("solana", byName));
  if (byName?.pin) raw = byName.pin.mint;
  if (!isAddress(raw)) throw coded("solana_swap.unknown_token", `"${raw}" is not USDC, SOL, cbBTC or a Solana mint address (a base58 address, 32 to 44 characters)`);
  const r = deps.rpc ?? defaultRpc();
  const { value } = await readSolanaRpc(
    () => r.getAccountInfo(address(raw), { encoding: "base64", commitment: "confirmed" }).send(),
    (why) => `the mint ${raw} could not be read from the chain (${why}); nothing was signed`,
    deps,
  );
  const info = parseMintAccount(value, raw);
  return isWrappedBtcId("solana", raw) ? asWrappedBtc(info) : info;
}

/**
 * The pinned cbBTC as read from the chain: its program and decimals must be the pin's, or it is refused (never counted as BTC). It stays a
 * "token" to this module's own balance accounting (major: null: the swap and the fee are measured exactly as for a token, and the fee is
 * taken on the USDC / SOL side, never in cbBTC: the kit's fee accounts are USDC and wrapped SOL only), but `wrapped_btc` names it a major
 * for the fee TIER, sizing and the limits. Its issuer's mint and freeze authorities are shown, not asked about per trade (as USDC's are not).
 */
function asWrappedBtc(info) {
  const pin = wrappedBtcById("solana", info.mint);
  if (info.decimals !== pin.decimals || info.program !== pin.program) {
    throw new Refused([refuse("solana_swap.wrapped_btc_mismatch", `the mint ${info.mint} is ${info.program_name} with ${info.decimals} decimals, but the kit pins ${pin.symbol} as Token with ${pin.decimals}; it is not counted as BTC and nothing was signed`)]);
  }
  // The chain-read notes stay (they name the authorities as the chain reports them); the per-trade confirms are dropped: the program is pinned
  // to classic Token (no extensions), so the only one would be the issuer's freeze authority, which USDC carries too and is not asked about.
  const notes = [`${pin.symbol} is Coinbase's wrapped BTC (the mint the kit pins); it is priced at the BTC price.`, ...(info.notes ?? [])];
  return { ...info, symbol: pin.symbol, wrapped_btc: pin.symbol, confirm: [], notes };
}

/** Throws Refused (`solana_swap.token_extension_refused`) when the mint's extensions rule it out. */
export function assertSolanaTokenTradable(token) {
  if (token.refusals?.length) throw new Refused(token.refusals);
  return token;
}

/** A token as one side of a swap. A long-tail token's `symbol` is its mint address. */
function tokenSide(info) {
  return { symbol: info.major ?? info.mint, mint: info.mint, decimals: info.decimals, program: info.program, major: info.major, wrappedBtc: info.wrapped_btc ?? null, label: info.major ?? info.wrapped_btc ?? shortMint(info.mint), info };
}
/** The symbol a side is classified under for the fee TIER: USDC / SOL, the pinned cbBTC (a major for the tier), or null for a token. */
const tierSymbol = (s) => s.major ?? s.wrappedBtc ?? null;

function unitsOf(s, amount) {
  if (s.major !== "USDC") return s.major === "SOL" ? solLamports(amount) : tokenUnits(amount, s.decimals, s.label);
  try {
    return usdcUnits(amount);
  } catch (err) {
    throw coded("solana_swap.bad_amount", err.message);
  }
}

/**
 * Which side carries the Sato fee, and on which leg: the input when there is a pinned fee account for it (USDC or SOL), else the
 * output when there is one for that, else null, and the swap carries no fee (one token for another, cbBTC included).
 * Verified against mainnet simulations on 2026-10-09: Jupiter takes the platform fee in the mint of the fee account it is
 * given, when that mint is either side of the swap. Buying (USDC -> token, SOL -> token) with the USDC or wrapped-SOL
 * account takes exactly the fee rate of the INPUT (7,500 of 5,000,000 USDC units at 15 bps), so the long-tail token never
 * carries the fee; selling takes it from the USDC or SOL OUTPUT before it reaches the agent, and the quoted output (and the
 * on-chain minimum) are after it. A fee account of a mint on neither side fails the build (custom error 3). Beware
 * `quote.platformFee.amount` on a buy: it is in units of the OUTPUT mint, not of the mint the fee is paid in. Nothing here reads it.
 */
function feeSideOf(a, b) {
  if (SATO_FEE_ACCOUNTS[a.mint]) return { side: a, leg: "input", account: SATO_FEE_ACCOUNTS[a.mint] };
  if (SATO_FEE_ACCOUNTS[b.mint]) return { side: b, leg: "output", account: SATO_FEE_ACCOUNTS[b.mint] };
  return null;
}

/**
 * The fee rate this kit builds a swap with, in basis points. `stated` is what Sato Hub's answer said (null: it did not say), `tier` the
 * kit's own reading of the pair. Nothing where neither side has a pinned fee account; the published rate, which is the one the owner
 * was shown, where Sato Hub did not say; never above FEE_BPS_MAX.
 */
export function solanaFeeBps({ mintIn, mintOut, stated, tier }) {
  if (!SATO_FEE_ACCOUNTS[mintIn] && !SATO_FEE_ACCOUNTS[mintOut]) return 0;
  return Math.min(stated ?? PUBLISHED_FEE_BPS[tier], FEE_BPS_MAX);
}

/** The sides of a swap that are neither USDC nor SOL (cbBTC is one of them here), the one sold first: none, one or two. */
const tailsOf = (a, b) => [a, b].filter((s) => !s.major);

async function parseIntent({ from, to, amount, slippageBps }, d) {
  const ia = await resolveSolanaToken(from, d);
  const ib = await resolveSolanaToken(to, d);
  if (ia.mint === ib.mint) throw coded("solana_swap.same_asset", "a swap needs two different assets");
  for (const t of [ia, ib]) assertSolanaTokenTradable(t);
  const a = tokenSide(ia);
  const b = tokenSide(ib);
  const units = unitsOf(a, amount);
  const slip = slippageBps ?? SLIPPAGE_BPS_DEFAULT;
  if (!Number.isInteger(slip) || slip < 1 || slip > SLIPPAGE_BPS_MAX) {
    throw coded("solana_swap.bad_slippage", `slippage must be a whole number of basis points from 1 to ${SLIPPAGE_BPS_MAX} (got ${slippageBps})`);
  }
  return { a, b, units, slip };
}

// ---------------------------------------------------------------- Jupiter's route instruction
//
// Jupiter's own instruction carries the numbers that decide what the swap may pay
// out: the quoted output, the slippage allowed on it, and the platform fee rate.
// They sit in the instruction data, so the kit reads them out of it.
//
// Source: Jupiter v6's Anchor IDL, read from the program's on-chain IDL account
// C88XWfp26heEmDkmfSzeXP7Fd7GQJ2j9dDTUsyiZbUTa on 2026-10-09, read again on 2026-12-07 (a copy is kept in
// test/fixtures/swap-solana/jupiter-idl.json; `node test/fixtures/swap-solana/idl.mjs`
// re-derives the tables below from the chain; the older github.com/jup-ag/jupiter-cpi
// idl.json has the same `route` but no *_v2 instructions).
//
//   route   discriminator e517cb977ae3ad2a = sha256("global:route")[0..8]
//   args    route_plan: Vec<RoutePlanStep>, in_amount u64, quoted_out_amount u64,
//           slippage_bps u16, platform_fee_bps u8      (all little-endian, Borsh)
//   accts   0 token_program, 1 user_transfer_authority (signer), 2 user_source_token_account,
//           3 user_destination_token_account, 4 destination_token_account (optional),
//           5 destination_mint, 6 platform_fee_account (optional), 7 event_authority, 8 program,
//           then the venues' own accounts. An optional account that is absent is
//           Jupiter's program id in its place (Anchor's convention).
//
//   shared_accounts_route   discriminator c1209b3341d69c81 = sha256("global:shared_accounts_route")[0..8]
//   args    id u8, then the same route_plan, in_amount, quoted_out_amount, slippage_bps,
//           platform_fee_bps as `route`
//   accts   0 token_program, 1 program_authority (PDA of Jupiter, seeds ["authority", [id]]),
//           2 user_transfer_authority (signer), 3 source_token_account (the user's),
//           4 program_source_token_account (the program authority's account for the source mint),
//           5 program_destination_token_account (the program authority's account for the
//           destination mint), 6 destination_token_account (the user's), 7 source_mint,
//           8 destination_mint, 9 platform_fee_account (optional), 10 token_2022_program
//           (optional), 11 event_authority, 12 program, then the venues' own accounts.
//   Intermediate tokens of a multi-hop route sit in accounts of the program authority, not
//   the agent's, so the agent needs no account for them. Builds on 2026-10-09 confirmed
//   accounts 1, 4 and 5 are exactly the derived PDA and its associated token accounts.
//
//   route_v2   discriminator bb64facc31c4af14 = sha256("global:route_v2")[0..8]
//   args    in_amount u64, quoted_out_amount u64, slippage_bps u16, platform_fee_bps u16,
//           positive_slippage_bps u16, then route_plan: Vec<RoutePlanStepV2>. A V2 step is a V1 step with
//           its share in basis points (u16) instead of percent (u8): one byte longer.
//   accts   0 user_transfer_authority (signer), 1 user_source_token_account,
//           2 user_destination_token_account, 3 source_mint, 4 destination_mint,
//           5 source_token_program, 6 destination_token_program, 7 destination_token_account
//           (optional), 8 event_authority, 9 program, then the platform fee account when
//           platform_fee_bps is not 0, then the venues' own accounts.
//   The IDL names no fee account: that it is the first account after the named ten was established
//   on 2026-12-28 with live builds, with and without a fee, and mainnet simulations of altered ones.
//   Another wrapped-SOL account in that place received the fee, with no complaint from the program, so
//   the check below is what holds the fee to Sato Hub's account. The account missing or moved fails, and
//   so does a rate of 0 with the account still there, or a positive_slippage_bps other than 0 (the program
//   then took the next account for something other than the first venue). An account in place 7 receives the output
//   instead of the one in place 2, and a wrong destination_token_program was not noticed by the
//   program: both are checked below too.
//
// api.jup.ag returned `route` for every USDC<->SOL build tried on 2026-10-09 ($1 to
// $500 and 0.01 to 3 SOL, fee on and off, 15 builds), and `shared_accounts_route` for
// long-tail tokens asked for with useSharedAccounts. `shared_accounts_route` is accepted only
// for a swap with a long-tail token (USDC <-> SOL keeps the direct, non-shared path), and
// `route_v2` only for the one build that asks for it: the last resort of a token buy
// or of one token for another (`unbuildable` in planSolanaSwap). Anything else, the *_with_token_ledger, exact_out_*,
// *_with_attestation and other *_v2 forms included, is refused by name rather than guessed at.
//
// 2026-12-07 (v0.6.3): Solana swaps were refused as `jupiter_instruction_unrecognized`
// from about 2026-11-18. The instruction form had NOT changed: nine read-only builds from
// api.jup.ag/swap/v1 that day (USDC <-> SOL at $25, $500 and 0.1 SOL; USDC, SOL and BONK
// to and from BONK, WIF, GOAT) all came back as `route` (USDC <-> SOL) or
// `shared_accounts_route` (a long-tail token), never a *_v2 form. What had changed is
// the venue list: Jupiter's Swap enum grew from 197 variants (the 2026-10-09 copy) to 221,
// and the best route now often goes through one of the new ones (ScorchV2 = 207 on five of
// the nine builds, GoonFiV4 = 204 and BisonFiMarketBackedV3 = 205 on USDC <-> SOL). The
// old table cannot find the end of such a route plan, so it refused seven of the nine. The
// tables below are re-derived from the on-chain IDL read that day, and planSolanaSwap now
// re-quotes around a venue the kit's copy does not know (excludeDexes), so the next new
// venue costs a slightly worse route, not a refused swap. Nothing it cannot read is signed.
// Re-read on 2026-12-28: 230 Swap variants and 27 CandidateSwap (the first 221 and 23 unchanged, in the same order).
// api.jup.ag/swap/v1 returns `route_v2` when the quote is asked for with instructionVersion=V2 and
// the build without shared accounts. shared_accounts_route_v2 is not asked for and stays refused.
//
// Why the whole route plan is walked and not just the last 19 bytes: Anchor ignores
// bytes left over after the arguments, so data can end with a harmless-looking copy of
// the tail while the program reads different numbers a little earlier. That was
// simulated on mainnet on 2026-10-09 (a copy of an honest tail appended after
// quoted_out=1 and slippage 10000 runs fine). The fixed-size arguments are therefore
// read at the position where the route plan ENDS, and the data must end there.
// `route_v2` has its arguments in front of the plan, so there the plan itself must end the data
// (the program refused extra bytes in that form, simulated on 2026-12-28; the kit does not rely on it).
export const JUPITER_ROUTE_DISCRIMINATOR = "e517cb977ae3ad2a";
export const JUPITER_SHARED_ROUTE_DISCRIMINATOR = "c1209b3341d69c81";
export const JUPITER_ROUTE_V2_DISCRIMINATOR = "bb64facc31c4af14";
export const JUPITER_INSTRUCTION_NAMES = {
  e517cb977ae3ad2a: "route",
  "96564774a75d0e68": "route_with_token_ledger",
  c1209b3341d69c81: "shared_accounts_route",
  e6798f50779f6aaa: "shared_accounts_route_with_token_ledger",
  d033ef977b2bed5c: "exact_out_route",
  b0d169a89a7d453e: "shared_accounts_exact_out_route",
  bb64facc31c4af14: "route_v2",
  d19853937cfed8e9: "shared_accounts_route_v2",
  "9d8ab85215f4f324": "exact_out_route_v2",
  "3560e5cad8bbfa18": "shared_accounts_exact_out_route_v2",
  a0752c34dc4d5140: "route_with_attestation",
  "252ef97ec9a238ca": "shared_accounts_route_with_attestation",
};
const JUPITER_ROUTE_ARGS_TAIL = 8 + 8 + 2 + 1;
/** The same arguments in `route_v2`, where they come before the route plan: the fee as a u16, and positive_slippage_bps. */
const JUPITER_ROUTE_V2_ARGS_HEAD = 8 + 8 + 2 + 2 + 2;
/**
 * Where each form puts the accounts the kit checks, by index (from the IDL's account lists,
 * see above). `min` is how many accounts the form has before the venues' own; `source` /
 * `dest` are the user's token accounts, `authority` the signer, `fee` the optional platform fee
 * account (Jupiter's program id when absent), `program` Jupiter's own program id. In `route_v2` the fee account is
 * there only with a fee; `min` counts it, and a swap with no fee has one account fewer.
 */
export const ROUTE_ACCOUNTS = Object.freeze({
  route: Object.freeze({ min: 9, tokenProgram: 0, authority: 1, source: 2, dest: 3, destMint: 5, fee: 6, program: 8 }),
  shared_accounts_route: Object.freeze({ min: 13, tokenProgram: 0, programAuthority: 1, authority: 2, source: 3, programSource: 4, programDest: 5, dest: 6, sourceMint: 7, destMint: 8, fee: 9, token2022Program: 10, program: 12 }),
  route_v2: Object.freeze({ min: 11, authority: 0, source: 1, dest: 2, sourceMint: 3, destMint: 4, sourceProgram: 5, destProgram: 6, secondDest: 7, program: 9, fee: 10 }),
});

// The size of one RoutePlanStep (and RoutePlanStepV2), from the IDL's types. Grammar: a number is that many
// fixed bytes; ["o", T] Option<T>; ["v", T] Vec<T>; ["t", ...T] fields in order;
// ["e", "Name"] an enum, whose payload (if any) is looked up by variant index below.
// Generated by test/fixtures/swap-solana/idl.mjs from the on-chain IDL above, and
// checked against that IDL variant by variant in test/swap-solana.test.js.
const ROUTE_STEP = ["t", ["e", "Swap"], 3];
const ROUTE_STEP_V2 = ["t", ["e", "Swap"], 4];
const ROUTE_ENUMS = {"CandidateSwap":{"variants":27,"payloads":{"0":9,"1":1,"2":9,"5":1,"7":1,"8":1,"9":1,"10":["t",1,["o",["v",2]]],"12":1,"14":1,"15":57,"16":65,"17":81,"19":1,"20":1,"21":1,"22":1,"23":16,"24":60,"26":1}},"Swap":{"variants":230,"payloads":{"8":1,"12":1,"15":1,"16":1,"17":1,"18":1,"21":1,"23":1,"24":1,"27":1,"28":1,"29":16,"33":4,"39":1,"41":4,"42":3,"43":10,"44":5,"45":5,"47":["t",1,["o",["v",2]]],"58":1,"60":1,"61":1,"64":1,"71":2,"75":["v",2],"81":8,"82":8,"85":1,"86":2,"87":9,"89":1,"94":1,"95":1,"103":["t",1,["o",["v",2]]],"104":1,"106":1,"107":1,"110":1,"111":["t",["v",["e","CandidateSwap"]],["o",1]],"116":1,"117":1,"118":9,"119":1,"120":["t",1,["v",1]],"121":1,"122":16,"123":48,"125":1,"126":17,"127":1,"129":1,"132":1,"135":10,"136":1,"141":1,"145":1,"146":["t",["v",["t",["e","CandidateSwap"],4]],2],"151":1,"152":1,"153":1,"155":2,"157":9,"159":8,"160":1,"161":5,"162":1,"164":1,"165":1,"166":1,"167":2,"168":1,"170":1,"171":1,"172":1,"174":1,"177":1,"178":1,"181":1,"182":1,"183":["t",1,["o",1]],"184":1,"185":57,"186":65,"187":2,"189":1,"190":81,"191":2,"192":1,"193":1,"194":1,"196":1,"197":1,"199":1,"203":1,"204":1,"205":1,"206":1,"207":16,"208":1,"209":1,"210":["v",2],"213":1,"215":1,"225":1,"226":1,"227":60,"229":1}}};

export const ROUTE_LAYOUT = Object.freeze({ step: ROUTE_STEP, step_v2: ROUTE_STEP_V2, enums: ROUTE_ENUMS });

/** The route data is not something this kit can read to its end. */
class RouteLayoutError extends Error {}
/**
 * The route goes through a venue (an enum variant) newer than this kit's copy of Jupiter's interface. `step` is the index of
 * the route-plan step it was found in (set by decodeJupiterRoute), `tag` the variant number.
 */
export class UnknownVenueError extends RouteLayoutError {
  constructor(message, enumName, tag) {
    super(message);
    this.enumName = enumName;
    this.tag = tag;
    this.step = null;
  }
}

/** Position just after one value of type `t` starting at `pos`. */
function skipValue(t, buf, pos, depth = 0) {
  if (depth > 12) throw new RouteLayoutError("the route plan is nested too deeply");
  if (typeof t === "number") {
    if (pos + t > buf.length) throw new RouteLayoutError("the route plan runs past the end of the instruction");
    return pos + t;
  }
  if (pos >= buf.length) throw new RouteLayoutError("the route plan runs past the end of the instruction");
  switch (t[0]) {
    case "t":
      for (const part of t.slice(1)) pos = skipValue(part, buf, pos, depth + 1);
      return pos;
    case "o":
      if (buf[pos] === 0) return pos + 1;
      if (buf[pos] === 1) return skipValue(t[1], buf, pos + 1, depth + 1);
      throw new RouteLayoutError("the route plan has a malformed optional value");
    case "v": {
      if (pos + 4 > buf.length) throw new RouteLayoutError("the route plan runs past the end of the instruction");
      const n = new DataView(buf.buffer, buf.byteOffset + pos, 4).getUint32(0, true);
      pos += 4;
      if (n > buf.length - pos) throw new RouteLayoutError("the route plan claims more entries than the instruction can hold");
      if (typeof t[1] === "number") return skipValue(n * t[1], buf, pos, depth + 1);
      for (let i = 0; i < n; i++) pos = skipValue(t[1], buf, pos, depth + 1);
      return pos;
    }
    case "e": {
      const e = ROUTE_ENUMS[t[1]];
      const tag = buf[pos];
      if (tag >= e.variants) {
        throw new UnknownVenueError(`the route goes through a ${t[1]} variant (${tag}), a trading venue this version cannot check; nothing was signed. ${UPDATE_OR_LATER}`, t[1], tag);
      }
      const payload = e.payloads[tag];
      return payload === undefined ? pos + 1 : skipValue(payload, buf, pos + 1, depth + 1);
    }
    default:
      throw new RouteLayoutError("internal: unknown layout");
  }
}

/**
 * Read a `route`, `shared_accounts_route` or `route_v2` instruction's data: { instruction, id, steps,
 * inAmount, quotedOut, slippageBps, platformFeeBps, positiveSlippageBps } (`id` is the shared form's leading
 * byte, null otherwise; `positiveSlippageBps` is there for `route_v2` only). Throws RouteLayoutError unless the
 * data is exactly discriminator (+ id) + route plan + the 19 fixed bytes, or for `route_v2` discriminator + the
 * 22 fixed bytes + route plan, with nothing after. Reading a form is not allowing it: checkJupiterRoute decides that.
 */
export function decodeJupiterRoute(data) {
  const buf = data instanceof Uint8Array ? data : Uint8Array.from(data);
  const hex = Buffer.from(buf.subarray(0, 8)).toString("hex");
  const shared = hex === JUPITER_SHARED_ROUTE_DISCRIMINATOR;
  const v2 = hex === JUPITER_ROUTE_V2_DISCRIMINATOR;
  const lead = shared ? 1 : v2 ? JUPITER_ROUTE_V2_ARGS_HEAD : 0; // before the route plan: the shared form's id byte, or v2's arguments
  const after = v2 ? 0 : JUPITER_ROUTE_ARGS_TAIL; // the arguments after it
  if (buf.length < 8 + lead + 4 + after) throw new RouteLayoutError("the instruction is too short to be a route");
  if (hex !== JUPITER_ROUTE_DISCRIMINATOR && !shared && !v2) throw new RouteLayoutError(`not a route instruction (${hex})`);
  const steps = new DataView(buf.buffer, buf.byteOffset + 8 + lead, 4).getUint32(0, true);
  if (steps < 1) throw new RouteLayoutError("the route has no steps");
  let pos = 12 + lead;
  for (let i = 0; i < steps; i++) {
    try {
      pos = skipValue(v2 ? ROUTE_STEP_V2 : ROUTE_STEP, buf, pos);
    } catch (err) {
      if (err instanceof UnknownVenueError && err.step === null) err.step = i;
      throw err;
    }
  }
  if (buf.length - pos !== after) {
    throw new RouteLayoutError(`the route plan ends at byte ${pos} of ${buf.length}, ${v2 ? "and in a route_v2 instruction nothing may follow it" : `which does not leave exactly the ${JUPITER_ROUTE_ARGS_TAIL} bytes of arguments`} (extra or missing bytes)`);
  }
  if (v2) {
    const head = new DataView(buf.buffer, buf.byteOffset + 8, JUPITER_ROUTE_V2_ARGS_HEAD);
    return {
      instruction: "route_v2",
      id: null,
      steps,
      inAmount: head.getBigUint64(0, true),
      quotedOut: head.getBigUint64(8, true),
      slippageBps: head.getUint16(16, true),
      platformFeeBps: head.getUint16(18, true),
      positiveSlippageBps: head.getUint16(20, true),
    };
  }
  const view = new DataView(buf.buffer, buf.byteOffset + pos, JUPITER_ROUTE_ARGS_TAIL);
  return {
    instruction: shared ? "shared_accounts_route" : "route",
    id: shared ? buf[8] : null,
    steps,
    inAmount: view.getBigUint64(0, true),
    quotedOut: view.getBigUint64(8, true),
    slippageBps: view.getUint16(16, true),
    platformFeeBps: view.getUint8(18),
  };
}

/**
 * The likely reason a simulated swap failed, in plain words, or null when the error is not one of these. Read from the
 * error as the RPC or Jupiter reported it (an object or a string). Jupiter's program errors are its IDL's: 6001
 * SlippageToleranceExceeded (0x1771), 6024 InsufficientFunds (0x1788), 6025 InvalidTokenAccount (0x1789, "either uninitialized or not
 * expected"; the numbers are on Jupiter's list of common errors, read 2026-12-27); custom error 1 is the token program's
 * InsufficientFunds. A venue called by Jupiter can use the same numbers for something else, hence "most likely".
 */
export function simFailureReason(err) {
  const s = typeof err === "string" ? err : jsonSafe(err ?? "");
  // The RPC's Custom code arrives as a number or, read through @solana/kit, a bigint that jsonSafe writes as "6001".
  if (/"Custom":\s*"?6001\b|0x1771\b|SlippageToleranceExceeded/i.test(s)) {
    return { kind: "slippage", words: "Most likely the price moved past the slippage limit between the quote and the simulation, so nothing would have been swapped. Try again; if it keeps failing, allow more slippage with --slippage-bps (up to the owner's cap) or swap a smaller amount" };
  }
  // Token program error 17 (0x11) is AccountFrozen: seen live on 2026-12-07 for a wallet whose USDC account the issuer froze.
  if (/"Custom":\s*"?17\b|custom program error: 0x11\b|AccountFrozen/i.test(s)) {
    return { kind: "account_frozen", words: "Most likely one of the wallet's token accounts in this swap is frozen by the token's issuer (a frozen account cannot send or receive); check the wallet's accounts on Solscan. The kit cannot unfreeze it" };
  }
  if (/"Custom":\s*"?6025\b|0x1789\b|InvalidTokenAccount\b/i.test(s)) {
    return { kind: "token_account", words: "Most likely the token is held in an account Jupiter does not use for this wallet (not the wallet's usual account for that token), or that account is not open; check the wallet's token accounts on Solscan. The same swap will stop again until that changes" };
  }
  if (/"Custom":\s*"?(1|6024)\b|0x1788\b|custom program error: 0x1\b|InsufficientFunds|insufficient (funds|lamports)/i.test(s)) {
    return { kind: "insufficient_funds", words: `Most likely the wallet does not hold enough of the token it is selling, or enough SOL for the network fee and a new token account (about ${Number(TOKEN_ACCOUNT_RENT) / 1e9} SOL each); check the balance (sato-agent balance) and swap a smaller amount or top up` };
  }
  return null;
}

/**
 * After a plan whose simulation paid less than its slippage limit allows: the next plan with the same `routeMemory` asks Jupiter for a
 * route around that plan's venues (`quoteAround` in planSolanaSwap). They add up over the tries of one swap.
 */
export function noteShortfall(routeMemory) {
  const { tried, short } = routeMemory ?? {};
  if (!tried?.venues?.length) return;
  const out = short && short.out > tried.out ? short.out : tried.out;
  routeMemory.short = { venues: [...new Set([...(short?.venues ?? []), ...tried.venues])], out };
}

/**
 * Can a fresh quote change this stop? "shortfall" when a simulation said the route paid less than quoted, "other" when it failed with no
 * reason the kit knows (a venue on the route, or a pool that moved), null for everything else: what a new quote cannot fix, and every
 * stop that is not a simulation's.
 */
export function freshQuoteMayHelp(err) {
  if (err?.slipped || err?.code === "solana_swap.jupiter_sim_slippage" || err?.code === "solana_swap.sim_slippage") return "shortfall";
  if (err?.code === "solana_swap.jupiter_sim_failed") return "other";
  return err instanceof Refused && !err.code && err.refusals[0]?.rule === "solana_swap.sim_failed" ? "other" : null;
}

/** A venue label from Jupiter's quote that may be sent back in excludeDexes. */
const VENUE_LABEL = /^[\w .()+-]{1,40}$/;

/**
 * For a built swap transaction: the route-plan step of a Jupiter route instruction that goes through a venue newer than this
 * kit's copy of Jupiter's interface, as { step, tag, enumName }, or null. Reads only instruction data (no lookup tables);
 * anything else wrong with the transaction is left to verifySolanaSwapPlan, which checks it in full.
 */
export function unknownVenueStep(swapTransaction) {
  let compiled;
  try {
    compiled = getCompiledTransactionMessageDecoder().decode(decodeTxBase64(swapTransaction).messageBytes);
  } catch {
    return null;
  }
  for (const ix of compiled.instructions ?? []) {
    if (compiled.staticAccounts[ix.programAddressIndex] !== JUPITER_PROGRAM || !ix.data) continue;
    try {
      decodeJupiterRoute(ix.data);
    } catch (err) {
      if (err instanceof UnknownVenueError) return { step: err.step, tag: err.tag, enumName: err.enumName };
    }
  }
  return null;
}

/** The least a swap with this much quoted output and slippage will accept as output (rounded down). */
export function minOutFor(quotedOut, slippageBps) {
  const keep = BigInt(Math.max(0, 10_000 - Number(slippageBps)));
  return (big(quotedOut) * keep) / 10_000n;
}

const b64 = getBase64Encoder();
function decodeTxBase64(text) {
  if (typeof text !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) throw coded("solana_swap.tx_unreadable", "the transaction is not base64");
  return getTransactionDecoder().decode(b64.encode(text));
}

// ---------------------------------------------------------------- Jupiter HTTP

let lastJupiterCall = 0;

/** How long a 429 answer asks to be left alone, in ms (Retry-After: seconds, or a date), or null when it does not say. */
function retryAfterMs(res, now) {
  const said = String(res.headers?.get?.("retry-after") ?? "").trim();
  if (!said) return null;
  const ms = /^\d+(\.\d+)?$/.test(said) ? Number(said) * 1_000 : Date.parse(said) - now;
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/**
 * One request to Jupiter. After a 429 it waits as long as Jupiter asks (else JUPITER_RETRY_WAITS_MS) and asks again, inside this call, as
 * long as the swap's waiting time (`d.jupiterWait`) lasts. `until`: a wait that would end after it is not started (a quote is too old by then).
 */
async function jupiter(path, { method = "GET", body, until = Infinity }, d) {
  const gap = d.minGapMs ?? JUPITER_MIN_GAP_MS;
  const wait = Math.min(gap, lastJupiterCall + gap - d.now()); // never longer than the gap, whatever the clock did
  if (wait > 0 && gap > 0) await d.sleep(wait);
  const headers = { "user-agent": d.userAgent, accept: "application/json" };
  if (body) headers["content-type"] = "application/json";
  const key = d.jupiterApiKey ?? process.env.SATO_AGENT_JUPITER_API_KEY;
  if (key) headers["x-api-key"] = key;
  const allowance = d.jupiterWait ?? { left: JUPITER_WAIT_PER_SWAP_MS };
  for (let attempt = 0; ; attempt++) {
    lastJupiterCall = d.now();
    let res;
    try {
      res = await d.fetch(`${d.jupiterBase}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
    } catch (err) {
      throw coded("solana_swap.jupiter_unavailable", `Jupiter did not answer (${err.name === "TimeoutError" ? `timed out after ${HTTP_TIMEOUT_MS / 1000} s` : err.message}); nothing was signed`);
    }
    let text;
    try {
      text = await res.text();
    } catch (err) {
      throw coded("solana_swap.jupiter_unavailable", `Jupiter's answer broke off (${err.name === "TimeoutError" ? `timed out after ${HTTP_TIMEOUT_MS / 1000} s` : err.message}); nothing was signed`);
    }
    if (res.status === 429) {
      const asked = retryAfterMs(res, d.now());
      const step = JUPITER_RETRY_WAITS_MS[Math.min(attempt, JUPITER_RETRY_WAITS_MS.length - 1)];
      const pause = Math.ceil(Math.max(asked ?? step, gap) + (d.random ?? Math.random)() * (asked === null ? step / 5 : 500));
      if (pause <= allowance.left && d.now() + pause <= until) {
        allowance.left -= pause;
        d.progress?.(`Jupiter is limiting how often it answers. Waiting ${Math.ceil(pause / 1_000)} s, then asking again.`);
        await d.sleep(pause);
        continue;
      }
    }
    if (!res.ok) {
      // The rule id (sent in the kit's outcome note) says which kind of answer stopped the swap; the text stays local.
      const message = `Jupiter answered HTTP ${res.status}: ${text.slice(0, 200)}${res.status === 429 ? " (Jupiter is limiting how often it answers, and it did not let up in the time this swap can wait; nothing was signed. Wait a minute and try again, or the owner can set a Jupiter API key in SATO_AGENT_JUPITER_API_KEY)" : ""}`;
      const code = res.status === 429 ? "solana_swap.jupiter_rate_limited"
        : res.status >= 500 ? "solana_swap.jupiter_unavailable"
          : NO_ROUTE.test(message) ? "solana_swap.no_route"
            : /TOKEN_NOT_TRADABLE|not tradable/i.test(text) ? "solana_swap.token_not_tradable"
              : SHARED_NOT_SUPPORTED.test(message) ? "solana_swap.route_unbuildable"
                // The address itself is gone: no other quote, build or wait can help, only a kit that uses Jupiter's newer one.
                : res.status === 404 || res.status === 410 ? "solana_swap.jupiter_retired"
                  : "solana_swap.jupiter_refused";
      // Jupiter's own text is left out of this one, so nothing in it can be read as another answer above.
      if (code === "solana_swap.jupiter_retired") {
        throw coded(code, `Please update Sato Agent to the latest version, then send this same swap again: \`${kitUpdateCommand("latest")}\`. Nothing was signed.`);
      }
      const hint = code === "solana_swap.no_route" ? " No route was found for this pair at this size; check the mint address and try a smaller amount. Nothing was signed."
        : code === "solana_swap.token_not_tradable" ? " This token cannot be traded yet (it may be too new, or have no pool); check that you passed the token's mint address. Nothing was signed."
          : code === "solana_swap.jupiter_unavailable" ? " Nothing was signed; send the same swap again in a minute."
            : "";
      throw coded(code, `${message}${hint}`);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw coded("solana_swap.jupiter_unavailable", `Jupiter answered something that is not JSON: ${text.slice(0, 120)}; nothing was signed`);
    }
  }
}

function withDefaults(deps = {}) {
  return {
    ...deps,
    now: deps.now ?? Date.now,
    sleep: deps.sleep ?? ((ms) => new Promise((res) => setTimeout(res, ms))),
    fetch: deps.fetch ?? globalThis.fetch,
    userAgent: deps.userAgent ?? userAgent(),
    jupiterBase: deps.jupiterBase ?? JUPITER_API,
  };
}

/**
 * What Jupiter's public quote says `units` of `inputMint` returns in `outputMint` right now (base units, a bigint), or null when
 * it has none. Jupiter only: no call to Sato Hub, so no public record. Used to size a token sale against the owner's limits BEFORE
 * Sato Hub is asked for its fee disclosure (run.js); advisory, as the plan built afterwards is sized and checked again.
 */
export async function publicQuoteOut({ inputMint, outputMint, units, slippageBps }, deps = {}) {
  const d = withDefaults(deps);
  const q = new URLSearchParams({ inputMint, outputMint, amount: String(units), slippageBps: String(slippageBps ?? SLIPPAGE_BPS_DEFAULT), swapMode: "ExactIn", restrictIntermediateTokens: "true" });
  try {
    const quote = await jupiter(`/quote?${q}`, {}, d);
    return /^\d+$/.test(String(quote?.outAmount)) && big(quote.outAmount) > 0n ? big(quote.outAmount) : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- plan

/**
 * Quote and build a swap. Writes nothing, signs nothing, and makes no call to Sato
 * Hub itself: this function only talks to Jupiter (Sato Hub's recommend / build-tx
 * calls write public receipts, so they are not used here). It is not the whole story
 * though: the caller (src/swap/run.js) asks Sato Hub for a signed fee disclosure
 * before a Solana swap, and Sato Hub keeps a public record of that quote (the asset
 * pair and the amount, not the wallet). Takes `deps.satoFeeBps`
 * from that disclosure (null: Sato Hub did not say; 0: it takes none). The fee built in is `solanaFeeBps`; one that is
 * missing, not stated or not the published rate is a note or a warning (run.js), never a refusal.
 *
 * The minimum output is set here, not copied: Jupiter's `outAmount` less the owner's
 * slippage, rounded down, which is what Jupiter's program works out from the numbers
 * in the transaction (verifySolanaSwapPlan checks that the transaction carries them).
 *
 * Either side is USDC, SOL, or any SPL or Token-2022 mint (a "long-tail" token, given as
 * its mint address). USDC <-> SOL is built as before: direct routes, no
 * shared accounts. With a long-tail token on one side or both Jupiter may route through other tokens, and
 * the build uses shared accounts (`shared_accounts_route`) so the intermediate tokens sit
 * in Jupiter's own accounts and the agent needs no account for them. Only a swap Jupiter will not
 * build that way is built, once, through the agent's own accounts: a sale as the plain `route`, a buy or a
 * swap of one token for another as `route_v2`. The Sato fee is
 * always on the USDC or SOL side: the input when buying, the output when selling, none where neither side is
 * one. For a long-tail token this reads the mint from the chain (`deps.rpc`).
 *
 *   plan = {
 *     chain, venue, agent, from, to, mint_in, mint_out,   (from / to: "USDC", "SOL", or the mint address)
 *     amount_in, quote: { out_amount, min_out, slippage_bps, price_impact_pct, price_impact_bps, route, route_hops, context_slot },
 *     fee: { bps, account, mint, leg: "input" | "output", max_units, symbol, text } | { bps: 0, account: null, text },
 *     findings: [], for the caller's own warnings about the plan (./run.js),
 *     token: the long-tail token as resolveSolanaToken returned it (the one bought, when both sides are one), or null,
 *     tokens: { in, out } as resolveSolanaToken returned them (decimals included),
 *     priority: { max_lamports, jupiter_estimate_lamports },
 *     usd_estimate (null when neither side is USDC), swap_transaction (base64, v0), last_valid_block_height, built_at,
 *     build: "shared" | "plain" | "plain_v2" (which of Jupiter's route instructions was asked for; verification reads the instruction
 *            itself, and allows `route_v2` only with "plain_v2", where a token is what comes out),
 *     disclosure: [lines to show the owner before anything is signed]
 *   }
 *
 * `price_impact_pct` is Jupiter's `priceImpactPct` as it sent it. Despite the name it is a
 * FRACTION (0.0344 means 3.44%; measured against a ladder of quote sizes on 2026-10-09), so
 * `price_impact_bps` is that figure in basis points, or null when Jupiter sent none. The
 * kit shows it and enforces nothing on it.
 */
export async function planSolanaSwap({ from, to, amount, slippageBps }, deps = {}) {
  const d = withDefaults(deps);
  const { a, b, units, slip } = await parseIntent({ from, to, amount, slippageBps }, d);
  // `tails`: the sides that are neither USDC nor SOL. `tail`: the one token of a buy or a sale; of two, the one bought.
  const tails = tailsOf(a, b);
  const tail = tails.at(-1) ?? null;
  const isPair = tails.length === 2;
  const agent = d.agent ?? activeAddress("svm");
  address(agent);

  const stated = d.satoFeeBps ?? null;
  if (stated !== null && (!Number.isInteger(stated) || stated < 0)) throw coded("solana_swap.bad_request", "satoFeeBps must be a whole number of basis points (from Sato Hub's quote), or null when it stated none");
  const tier = pairTier(tierSymbol(a), tierSymbol(b));
  const feeBps = solanaFeeBps({ mintIn: a.mint, mintOut: b.mint, stated, tier });
  // The fee account is pinned per mint of the fee side (USDC or wSOL; never another
  // token). A different one from the caller (or a response) is a kit release, not something to follow.
  const { side: feeSide = null, leg: feeLeg = null, account: pinned = null } = feeSideOf(a, b) ?? {};
  if (feeBps > 0 && d.feeAccount !== undefined && d.feeAccount !== pinned) {
    throw new Refused([refuse("solana_swap.fee_account_unpinned", `the fee account ${d.feeAccount} is not the one this kit pins for ${feeSide.symbol} (${pinned}); update the kit rather than follow it`)]);
  }

  // USDC <-> SOL: direct routes only. A route through a third token (USDC -> USDT -> SOL) makes
  // Jupiter create the agent's account for that token, a step the kit does not allow, so a fresh
  // wallet would be refused (seen live, 2026-10-09). USDC/SOL has deep direct pools.
  // With a long-tail token the route may go through other tokens (many trade only against SOL),
  // and the build uses shared accounts: the hops then sit in Jupiter's own accounts.
  const q = new URLSearchParams({ inputMint: a.mint, outputMint: b.mint, amount: units.toString(), slippageBps: String(slip), swapMode: "ExactIn", restrictIntermediateTokens: "true" });
  if (!tail) q.set("onlyDirectRoutes", "true");
  if (feeBps > 0) q.set("platformFeeBps", String(feeBps));
  let quotedAt = 0; // of the last quote, the one that is built: a wait for Jupiter never makes it older than a plan may be
  const build = (body) => jupiter("/swap", { method: "POST", body, until: quotedAt + PLAN_MAX_AGE_MS }, d);
  const quoteWithout = async (excluded, { small = false, v2 = false } = {}) => {
    const qq = new URLSearchParams(q);
    if (v2) qq.set("instructionVersion", "V2"); // the build that follows is then `route_v2`
    if (excluded.length) qq.set("excludeDexes", excluded.join(","));
    if (small) qq.set("maxAccounts", String(SMALL_ROUTE_ACCOUNTS));
    const got = await jupiter(`/quote?${qq}`, {}, d);
    quotedAt = d.now();
    checkQuote(got, { a, b, units, slip, feeBps });
    return got;
  };
  // Some venues quote a price they do not pay: Manifest and Meteora DLMM Pro were seen quoting USDC -> SOL up to 1% better than their
  // own simulation delivered, in about half of their quotes (2026-12-28). Jupiter then picks them as the best price, and a second quote
  // picks them again. So the fresh try after such a stop asks around the venues that fell short (`known.short`, see noteShortfall).
  // It is a preference only: with no other route, or only a much worse one, the quote is asked for as before.
  const quoteAround = async (left) => {
    const short = (known.short?.venues ?? []).filter((v) => !left.includes(v));
    if (short.length) {
      try {
        const other = await quoteWithout([...left, ...short]);
        if (big(other.outAmount) * 10_000n >= known.short.out * (10_000n - SHORT_ROUTE_MAX_WORSE_BPS)) return other;
      } catch (err) {
        if (!NO_ROUTE.test(String(err.message))) throw err;
      }
      known.short = null;
    }
    return quoteWithout(left);
  };
  let quote;

  const bodyFor = (quoteResponse, shared = !!tail) => ({
    userPublicKey: agent,
    quoteResponse,
    wrapAndUnwrapSol: true,
    // USDC <-> SOL: ask for the plain `route` instruction. Left to itself Jupiter sometimes
    // answers with `shared_accounts_route` (seen live on 2026-10-09, about one build in three),
    // which a USDC <-> SOL swap here would then refuse. With a long-tail token the shared form
    // is what is wanted (it is decoded and checked, see checkJupiterRoute); the plain forms are only
    // the last resort (`unbuildable` below).
    useSharedAccounts: shared,
    dynamicComputeUnitLimit: true,
    // Capped, not "auto": Jupiter picks a level, we bound what it may cost.
    prioritizationFeeLamports: { priorityLevelWithMaxLamports: { maxLamports: PRIORITY_MAX_LAMPORTS, priorityLevel: "high" } },
    ...(feeBps > 0 ? { feeAccount: pinned } : {}),
  });
  // A route through a venue Jupiter cannot build with shared accounts (an order book such as
  // Manifest or Hadron, which it calls a "simple AMM") is answered 400 NOT_SUPPORTED, every time
  // (2026-10-19: a bot's swaps of two pump.fun tokens failed this way until it swapped around the
  // kit, without the fee). So the quote is asked for again WITHOUT every venue that could not be
  // built so far (a few rounds: the next best route can be another order book), and built the same
  // way, with the same fee. The last quote is what the plan shows and what verification checks.
  // When the rounds have run out, one build through the agent's own accounts is tried, once. For a
  // SALE that is the plain `route` form: a Token-2022 token whose only pool could not be built with
  // shared accounts sold that way for USDC and for SOL, with the fee in the pinned account, and passed
  // every check here (unsigned builds simulated on mainnet, 2026-12-27). For a BUY that form is no way
  // out: with the fee in wSOL and a Token-2022 token, Jupiter's own simulation fails
  // (IncorrectTokenProgramID). `route_v2`, which names a token program for each side, is one: such a
  // token was bought with SOL and with USDC, with the whole fee in the pinned account (the same way, 2026-12-28).
  // One token for another takes that form too: each side can be under its own token program.
  // Order books are excluded first (they are what Jupiter cannot build this way); only when the failing
  // route names none of them is every venue on it excluded.
  //
  // The same way out serves a route through a venue newer than this kit's copy of Jupiter's
  // interface (2026-12-07, see the route instruction notes above): the built transaction is read
  // here, and if a route-plan step is a venue the kit does not know, that step's venue is left out
  // and the quote asked for again. Nothing is decided here: the transaction that comes out is
  // still decoded and checked in full by verifySolanaSwapPlan before anything is signed.
  //
  // One swap can be planned more than once (a fresh try, a tighter quote, a rebuild before signing). `deps.routeMemory`, one object
  // the caller keeps for that swap, carries over what Jupiter could not build and which venues it was asked to avoid, no price, so a later plan starts from there
  // and the rounds are counted over the whole swap. Every plan still gets its own fresh quote and is checked in full.
  const known = d.routeMemory ?? {};
  const excluded = [...(known.excluded ?? [])];
  const unreadable = [...(known.unreadable ?? [])];
  let firstOut = known.firstOut;
  const labelsOf = (q) => [...new Set((q.routePlan ?? []).map((r) => r?.swapInfo?.label).filter((l) => typeof l === "string" && VENUE_LABEL.test(l) && !excluded.includes(l)))];
  // Which kind of venue was left out first: the best route (firstOut) went through that one.
  let firstKind = known.firstKind ?? null;
  /** Leaves `venues` out of every quote for this swap from here on. `what` and `code`: how it is said if no route is left. */
  const leaveOut = (venues, kind, what, code) => {
    excluded.push(...venues);
    if (kind === "unreadable") unreadable.push(...venues);
    firstKind ??= kind;
    Object.assign(known, { excluded: [...excluded], unreadable: [...unreadable], firstOut, firstKind, rounds: (known.rounds ?? 0) + 1, left: { what, code } });
  };
  let built;
  let form = tail ? "shared" : "plain";
  const selling = tail !== null && !isPair && tail === a;
  const DO_NOT = "Tell the owner; do not swap another way.";
  const NOT_AGAIN = `Repeating the same swap will not help${selling ? ", and a very small holding can cost more to sell than it returns" : ""}.`;
  // The hops of a plain route sit in the agent's own accounts, so it may pass through the swap's own tokens, USDC and wrapped SOL only.
  const own = new Set([...tails.map((t) => t.mint), USDC_MINT, WSOL_MINT]);
  const inOwn = (s) => own.has(s?.swapInfo?.inputMint) && own.has(s?.swapInfo?.outputMint);
  const staysInOwn = (x) => Array.isArray(x.routePlan) && x.routePlan.length > 0 && x.routePlan.every(inOwn);
  /** The venues of the hops that touch any other token, never one the token itself is sold (or bought) through: that may be its only pool. */
  const venuesOutside = (x) => {
    const labels = (steps) => steps.map((s) => s?.swapInfo?.label).filter((l) => typeof l === "string" && VENUE_LABEL.test(l));
    const steps = Array.isArray(x.routePlan) ? x.routePlan : [];
    const tradesToken = labels(steps.filter((s) => (!a.major && s?.swapInfo?.inputMint === a.mint) || (!b.major && s?.swapInfo?.outputMint === b.mint)));
    return [...new Set(labels(steps.filter((s) => !inOwn(s))))].filter((l) => !tradesToken.includes(l));
  };
  let ownRoute = null; // how the plain form's quote was narrowed to such a route, when it had to be
  const trade = isPair ? "swap" : selling ? "sale" : "buy";
  /**
   * The routes of a token swap that Jupiter will not build with shared accounts have run out. It is built once in the plain form (a
   * sale as `route`, a buy or a swap of two tokens as `route_v2`), from a fresh quote with everything else the same; it sets `quote`, `built` and `form`, and
   * what comes out is held to every check, like any other build. A swap the plain form cannot carry ends with `code` as before. At
   * most three quotes and one build in the first plan, and one of each in a later plan once MAX_OWN_ROUTE_REQUOTES is used.
   */
  const unbuildable = async (code, what) => {
    // What to do comes first: the end of a long message can be cut where it is shown.
    const stop = (tried = "", again = NOT_AGAIN) => coded(code, [`${what}; nothing was signed.`, DO_NOT, again, tried].filter(Boolean).join(" "));
    if (!known.plain) d.progress?.(`Looking for another way to build this ${trade}; this can take a few seconds.`);
    known.plain = { code, what };
    // Jupiter's best route often ends through a third token (coin > SOL > another > USDC). It is asked again without the venues of
    // those hops, then for a small route: both gave a route the agent's accounts can carry, at about the same price (live quotes,
    // 2026-12-27). `way` is how this swap asks, kept for its later plans, and starts from what its first quote showed.
    const way = (known.way ??= { avoid: [], small: false, requotes: 0 });
    let fresh;
    for (;;) {
      fresh = null;
      try {
        fresh = await quoteWithout(way.avoid, { small: way.small, v2: !selling });
      } catch (err) {
        if (err?.code !== "solana_swap.no_route") throw err; // a rate limit or a timeout is that error
        if (!way.avoid.length && !way.small) throw stop();
      }
      if (fresh && !way.avoid.length && !way.small) known.firstOut = firstOut ??= fresh.outAmount;
      if (fresh && staysInOwn(fresh)) break;
      if (way.requotes >= MAX_OWN_ROUTE_REQUOTES) throw stop();
      way.requotes++;
      const more = fresh ? venuesOutside(fresh).filter((v) => !way.avoid.includes(v)) : [];
      if (way.small && !more.length) throw stop();
      if (way.small || (more.length && way.requotes < MAX_OWN_ROUTE_REQUOTES)) way.avoid = [...way.avoid, ...more];
      else Object.assign(way, { avoid: [], small: true });
    }
    const both = (why) => `Both ways of building the ${trade} were tried: ${why}.`;
    let got;
    try {
      got = await build(bodyFor(fresh, false));
    } catch (err) {
      if (["solana_swap.jupiter_rate_limited", "solana_swap.jupiter_unavailable", "solana_swap.jupiter_retired"].includes(err?.code)) throw err;
      throw stop(both("neither could be built"));
    }
    const newer = typeof got?.swapTransaction === "string" ? unknownVenueStep(got.swapTransaction) : null;
    if (newer) {
      const label = Number.isInteger(newer.step) ? fresh.routePlan[newer.step]?.swapInfo?.label : undefined;
      throw coded("solana_swap.venue_unreadable", `${what}, and the only other way to build the ${trade} goes through a trading venue this version cannot check (${typeof label === "string" && VENUE_LABEL.test(label) ? label : `variant ${newer.tag}`}); nothing was signed. ${UPDATE_OR_LATER} Do not swap another way.`);
    }
    if (got?.simulationError) {
      const why = simFailureReason(got.simulationError);
      // A price that moved is the one reason here that another try can change.
      const slipped = why?.kind === "slippage";
      throw Object.assign(stop(both(`the last one failed its simulation: ${jsonSafe(got.simulationError).slice(0, 200)}${why ? `. ${why.words}` : ""}`), slipped ? "" : NOT_AGAIN), slipped ? { slipped } : {});
    }
    quote = fresh;
    built = got;
    form = selling ? "plain" : "plain_v2";
    ownRoute = way.avoid.length > 0 || way.small ? way : null;
    excluded.length = 0; // what could not be built with shared accounts was not left out of this quote
    unreadable.length = 0;
  };
  /** Quotes again around `excluded`. True when no route was left and the swap was built in the plain form instead. */
  const requote = async (what, code) => {
    try {
      quote = await quoteAround(excluded);
      return false;
    } catch (again) {
      // Only Jupiter saying there is no route means there is none; a rate limit, a timeout or a
      // quote that does not match the request is that error, as it would be on a first quote.
      if (!NO_ROUTE.test(String(again.message))) throw again;
      const none = `${what} (through ${excluded.join(", ")}), and no other route was found`;
      if (code !== "solana_swap.no_buildable_route") throw coded(code, `${none}; nothing was signed. ${code === "solana_swap.venue_unreadable" ? `${UPDATE_OR_LATER} Do not swap another way.` : DO_NOT}`);
      await unbuildable(code, none);
      return true;
    }
  };
  let done = false; // built in the plain form, and there is nothing left to try
  /**
   * The rounds have run out, or the route names no venue to leave out, while the quotes still went around venues that fell short: that preference must not be what stops a swap, so
   * it is dropped, and one more quote is asked for around only what could not be built. False when there was no such preference.
   */
  const withoutPreference = () => {
    if (!known.short) return false;
    known.short = null;
    return true;
  };
  if (known.plain) {
    await unbuildable(known.plain.code, known.plain.what);
    done = true;
  } else if (excluded.length) {
    done = await requote(known.left.what, known.left.code);
  } else {
    quote = await quoteAround([]);
    known.firstOut = firstOut = quote.outAmount;
    if (tail) known.way = { avoid: venuesOutside(quote), small: false, requotes: 0 };
  }
  const again = excluded.length > 0; // the first quote was asked for by an earlier plan
  for (let round = known.rounds ?? 0; !done; round++) {
    try {
      built = await build(bodyFor(quote));
    } catch (err) {
      if (!tail || !SHARED_NOT_SUPPORTED.test(String(err.message))) throw err;
      const labels = labelsOf(quote);
      const books = labels.filter((l) => ORDER_BOOK_VENUES.test(l));
      const venues = books.length ? books : labels;
      if ((!venues.length || round >= MAX_UNBUILDABLE_ROUNDS) && !withoutPreference()) {
        await unbuildable("solana_swap.route_unbuildable", `this token's routes (through ${[...excluded.filter((v) => !unreadable.includes(v)), ...venues].join(", ") || "an unnamed venue"}) could not be built`);
        break;
      }
      leaveOut(venues, "unbuildable", "this token's best routes could not be built", "solana_swap.no_buildable_route");
      done = await requote(known.left.what, known.left.code);
      continue;
    }
    const unknown = typeof built?.swapTransaction === "string" ? unknownVenueStep(built.swapTransaction) : null;
    if (!unknown) break;
    // The step's own venue when the quote names it; otherwise every venue on the route.
    const stepLabel = Number.isInteger(unknown.step) ? quote.routePlan?.[unknown.step]?.swapInfo?.label : undefined;
    const venues = typeof stepLabel === "string" && VENUE_LABEL.test(stepLabel) && !excluded.includes(stepLabel) ? [stepLabel] : labelsOf(quote);
    if ((!venues.length || round >= MAX_UNBUILDABLE_ROUNDS) && !withoutPreference()) {
      throw coded("solana_swap.venue_unreadable", `the routes for this swap go through trading venues this version cannot check (${[...unreadable, ...venues].join(", ") || `variant ${unknown.tag}`}); nothing was signed. ${UPDATE_OR_LATER} Do not swap another way.`);
    }
    leaveOut(venues, "unreadable", "the routes for this swap go through trading venues this version cannot check or build", "solana_swap.venue_unreadable");
    await requote(known.left.what, known.left.code);
  }
  known.tried = { venues: labelsOf(quote), out: big(quote.outAmount) };
  if (typeof built?.swapTransaction !== "string" || !built.swapTransaction) throw coded("solana_swap.jupiter_bad_build", "Jupiter returned no transaction; nothing was signed");
  if (built.simulationError) {
    const why = simFailureReason(built.simulationError);
    throw coded(why ? `solana_swap.jupiter_sim_${why.kind}` : "solana_swap.jupiter_sim_failed", `Jupiter's own simulation of the swap failed: ${jsonSafe(built.simulationError).slice(0, 200)}${why ? `. ${why.words}` : ""}; nothing was signed`);
  }
  if (!Number.isFinite(built.lastValidBlockHeight)) throw coded("solana_swap.jupiter_bad_build", "Jupiter returned no lastValidBlockHeight; nothing was signed");

  const outAmount = big(quote.outAmount);
  // Jupiter's own threshold is the same number rounded up by one at most (checkQuote); the
  // kit uses the rounded-down one so that what it promises is never above what the
  // transaction enforces.
  const minOut = minOutFor(outAmount, slip);

  // The fee: always on the USDC or SOL side. Buying (or USDC <-> SOL) it comes out of the input;
  // selling a long-tail token it comes out of the USDC or SOL received. Either way the
  // fee account is the pinned one for that mint, so the fee is never paid in another token. No such side: no fee.
  let maxFeeUnits = 0n;
  let fee = { bps: 0, account: null, text: "No Sato Hub fee on this swap." };
  if (feeBps > 0) {
    if (feeLeg === "input") {
      maxFeeUnits = (units * BigInt(feeBps) + 9_999n) / 10_000n;
      fee = {
        bps: feeBps, account: pinned, mint: feeSide.mint, leg: "input", symbol: feeSide.symbol, max_units: maxFeeUnits.toString(),
        text: `Sato Hub fee: ${feeBps / 100}% of the ${feeSide.symbol} you swap (up to ${formatUnits(maxFeeUnits, feeSide.decimals)} ${feeSide.symbol}), paid in ${feeSide.symbol} to Sato Hub's Jupiter referral token account ${pinned} inside this same transaction. It comes out of the amount you swap; nothing is added on top.`,
      };
    } else {
      // Jupiter's quoted output is already after the fee; the fee is that share of what the pool paid out.
      maxFeeUnits = (outAmount * BigInt(feeBps) + BigInt(10_000 - feeBps - 1)) / BigInt(10_000 - feeBps) + 1n;
      fee = {
        bps: feeBps, account: pinned, mint: feeSide.mint, leg: "output", symbol: feeSide.symbol, max_units: maxFeeUnits.toString(), estimated: true,
        text: `Sato Hub fee: ${feeBps / 100}% of the ${feeSide.symbol} the swap pays out (about ${formatUnits(maxFeeUnits, feeSide.decimals)} ${feeSide.symbol} at Jupiter's estimate), paid in ${feeSide.symbol} to Sato Hub's Jupiter referral token account ${pinned} inside this same transaction. It comes out of what you receive, before it reaches you; nothing is added on top, and nothing is ever taken in the other token.`,
      };
    }
  }

  // USD size, where it can be read off a USDC side. A SOL <-> long-tail swap has none: the caller prices it independently.
  const usd = a.major === "USDC" ? unitsToUsd(units) : b.major === "USDC" ? unitsToUsd(outAmount) : null;
  const route = (quote.routePlan ?? []).map((r) => r?.swapInfo?.label).filter(Boolean);
  const impactFraction = Number(quote.priceImpactPct);
  const solPrice = tail && (a.major === "USDC" || b.major === "USDC") ? solForUsdc(quote, a.major === "USDC") : null;
  const solThrough = isPair ? solPassedThrough(quote) : null;
  const plan = {
    chain: "solana",
    venue: "jupiter",
    agent,
    from: a.symbol,
    to: b.symbol,
    mint_in: a.mint,
    mint_out: b.mint,
    amount_in: units.toString(),
    quote: {
      out_amount: outAmount.toString(),
      min_out: minOut.toString(),
      slippage_bps: slip,
      // Jupiter's figure as sent: a fraction (0.01 = 1%), whatever the name says. Shown, never enforced.
      price_impact_pct: quote.priceImpactPct ?? null,
      price_impact_bps: quote.priceImpactPct != null && Number.isFinite(impactFraction) ? Math.round(impactFraction * 10_000) : null,
      route,
      route_hops: (quote.routePlan ?? []).length,
      context_slot: quote.contextSlot ?? null,
      ...(solPrice ? { sol_for_usdc: solPrice } : {}),
      ...(solThrough ? { sol_through_lamports: solThrough } : {}),
    },
    fee,
    findings: [], // what the caller has to say about it (./run.js: the fee beside Sato Hub's answer, that answer's signature)
    token: tail ? tail.info : null,
    tokens: { in: a.info, out: b.info },
    priority: { max_lamports: PRIORITY_MAX_LAMPORTS, jupiter_estimate_lamports: Number.isFinite(built.prioritizationFeeLamports) ? built.prioritizationFeeLamports : null },
    usd_estimate: usd,
    swap_transaction: built.swapTransaction,
    last_valid_block_height: built.lastValidBlockHeight,
    built_at: d.now(),
    build: form,
  };
  plan.disclosure = [
    `Swap ${formatUnits(units, a.decimals)} ${a.label} for ${b.label} on Solana through Jupiter${route.length ? ` (${route.join(" > ")})` : ""}.`,
    `You receive at least ${formatUnits(minOut, b.decimals)} ${b.label} (Jupiter's estimate is ${formatUnits(outAmount, b.decimals)}; slippage limit ${slip / 100}%). That minimum is written into the transaction, and this kit reads it back out of the transaction and checks it before signing. If the swap cannot deliver it, the transaction fails and nothing is swapped.`,
    fee.text,
    `Network fee: ${Number(BASE_FEE_LAMPORTS) / 1e9} SOL plus a priority fee of at most ${PRIORITY_MAX_LAMPORTS / 1e9} SOL. If you have no ${b.major === "USDC" ? "USDC" : b.major === "SOL" ? "wrapped SOL" : "token"} account yet, creating one costs about ${Number(TOKEN_ACCOUNT_RENT) / 1e9} SOL rent${b.symbol === "SOL" ? " (refunded when it is closed)" : ""}.`,
  ];
  if (tail) {
    plan.disclosure.splice(1, 0, ...tails.flatMap(({ info: t }) => [
      `${!isPair ? "The token" : t === a.info ? "The token you swap" : "The token you get"} is the ${t.program_name} mint ${t.mint} (${t.decimals} decimals), read from the chain just now.`,
      ...t.notes,
    ]));
    if (plan.quote.price_impact_bps !== null) {
      plan.disclosure.push(`Price impact: Jupiter estimates this swap moves the price by about ${plan.quote.price_impact_bps / 100}% at this size. It is shown for you to weigh; the kit does not limit it. ${route.length > 1 ? "The route goes through more than one pool." : ""}`.trim());
    }
  }
  if (ownRoute) {
    // The plain form, and Jupiter's best route was not one it can carry: say so, and what that cost.
    if (ownRoute.avoid.length) plan.excluded_venues = [...ownRoute.avoid];
    plan.first_quote_out_amount = String(firstOut);
    plan.disclosure.push(`The best route for this ${trade} could not be built, so this one is used instead. It passes through ${tails.map((t) => t.label).join(", ")}, USDC and SOL only. The estimate for the best route was ${formatUnits(big(firstOut), b.decimals)} ${b.label} when the kit first asked for this swap, a little earlier.`);
  }
  if (excluded.length) {
    // The best route could not be built with the accounts this kit uses: say what was left out and what it cost.
    plan.excluded_venues = [...excluded];
    plan.first_quote_out_amount = String(firstOut);
    const unbuildable = excluded.filter((v) => !unreadable.includes(v));
    if (unreadable.length) plan.unreadable_venues = [...unreadable];
    // "The best route" names the kind that was left out first (firstOut is that route's estimate); the other is "a route".
    const parts = {
      unbuildable: unbuildable.length ? `(through ${unbuildable.join(", ")}) could not be built` : null,
      unreadable: unreadable.length ? `(through ${unreadable.join(", ")}) goes through a trading venue this version cannot check` : null,
    };
    const order = firstKind === "unreadable" ? ["unreadable", "unbuildable"] : ["unbuildable", "unreadable"];
    const why = order.filter((k) => parts[k]).map((k, i) => `${i === 0 ? "The best route" : "a route"} ${parts[k]}`).join(", and ");
    plan.disclosure.push(`${why}, so this is the next best route. The estimate for the best route was ${formatUnits(big(firstOut), b.decimals)} ${b.label}${again ? " when the kit first asked for this swap, a little earlier" : ""}.`);
  }
  return plan;
}

/**
 * What the quote's own steps between SOL and USDC trade: { lamports, usdc_units }, the one SOL price a token swap with USDC holds. In a
 * sale those are the steps from SOL to USDC, in a buy (`buying`) those from USDC to SOL. Null without such a step. It is Jupiter's word
 * and nothing else checks it: a dishonest quote could make a cost in SOL look small in USDC. The caps in lamports are the limit, and the
 * figure in SOL shown to the owner does not depend on it.
 */
function solForUsdc(quote, buying) {
  const [input, output] = buying ? [USDC_MINT, WSOL_MINT] : [WSOL_MINT, USDC_MINT];
  let lamports = 0n;
  let usdc = 0n;
  for (const { swapInfo: s } of quote.routePlan ?? []) {
    if (s?.inputMint !== input || s.outputMint !== output) continue;
    if (!/^\d+$/.test(String(s.inAmount)) || !/^\d+$/.test(String(s.outAmount))) return null;
    lamports += BigInt(buying ? s.outAmount : s.inAmount);
    usdc += BigInt(buying ? s.inAmount : s.outAmount);
  }
  return lamports > 0n && usdc > 0n ? { lamports: lamports.toString(), usdc_units: usdc.toString() } : null;
}

/**
 * How much SOL a swap of one token for another passes through on the way, in lamports (a string), or null when its route has no step
 * into or out of SOL. It is the one figure such a swap has to weigh a cost in SOL against, and Jupiter's word like `solForUsdc`.
 */
function solPassedThrough(quote) {
  const steps = (quote.routePlan ?? []).map((r) => r?.swapInfo).filter(Boolean);
  const sum = (list, field) => (list.every((s) => /^\d+$/.test(String(s[field]))) ? list.reduce((n, s) => n + BigInt(s[field]), 0n) : 0n);
  const lamports = sum(steps.filter((s) => s.outputMint === WSOL_MINT), "outAmount") || sum(steps.filter((s) => s.inputMint === WSOL_MINT), "inAmount");
  return lamports > 0n ? lamports.toString() : null;
}

function checkQuote(quote, { a, b, units, slip, feeBps }) {
  const bad = (m) => {
    throw coded("solana_swap.quote_mismatch", `Jupiter's quote does not match the request (${m}); nothing was signed`);
  };
  if (!quote || typeof quote !== "object") bad("no quote");
  if (quote.inputMint !== a.mint || quote.outputMint !== b.mint) bad("different assets");
  if (quote.swapMode !== "ExactIn") bad("not an exact-input quote");
  if (String(quote.inAmount) !== units.toString()) bad("different input amount");
  if (Number(quote.slippageBps) !== slip) bad("different slippage");
  if (!/^\d+$/.test(String(quote.outAmount)) || !/^\d+$/.test(String(quote.otherAmountThreshold))) bad("no output amounts");
  const out = big(quote.outAmount);
  const min = big(quote.otherAmountThreshold);
  if (out <= 0n || min <= 0n || min > out) bad("output amounts are inconsistent");
  // The floor Jupiter reports must be the slippage the owner asked for (to the unit):
  // neither looser nor tighter than the rounded-down value, give or take the one unit
  // Jupiter rounds up by.
  const floor = minOutFor(out, slip);
  if (min < floor) bad("the minimum output is looser than the slippage limit");
  if (min > floor + 1n) bad("the minimum output does not match the slippage limit");
  if (feeBps > 0 && Number(quote.platformFee?.feeBps) !== feeBps) bad("the platform fee was not applied");
  if (feeBps === 0 && big(quote.platformFee?.amount) > 0n) bad("an unrequested platform fee");
}

// ---------------------------------------------------------------- inspection (static)

const u32 = (data, at = 1) => new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(at, true);
const u64 = (data, at = 1) => new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(at, true);

async function derivedAta(owner, mint, tokenProgram = TOKEN_PROGRAM_ADDRESS) {
  const [ata] = await findAssociatedTokenPda({ owner: address(owner), mint: address(mint), tokenProgram: address(tokenProgram) });
  return ata;
}

/**
 * Check Jupiter's route instruction(s) against what was asked for and disclosed.
 * `jup` is every top-level instruction to Jupiter's program, `{ n, data, accts }`.
 * Pushes refusals; returns the decoded route, or null when there is no single
 * readable route instruction of a form allowed here.
 */
async function checkJupiterRoute(jup, o, ata, refusals) {
  // The shared-accounts form is read only for a swap with a long-tail token; USDC <-> SOL keeps the plain route.
  const allowShared = o.tails.length > 0;
  // `route_v2` only where the kit asked for it, and only where a long-tail token is what comes out.
  const allowV2 = o.routeV2 === true && o.tails.some((t) => t.mint === o.mintOut);
  const hasFee = !!o.feeAccount && o.feeBps > 0;
  const forms = `the plain "route" instruction${allowV2 ? ", shared_accounts_route and route_v2" : allowShared ? " and shared_accounts_route" : ""}`;
  if (jup.length !== 1) refusals.push(refuse("solana_swap.jupiter_route_count", `the transaction has ${jup.length} Jupiter instructions; a swap here has exactly one route instruction`));
  let single = null;
  for (const { n, data } of jup) {
    const hex = Buffer.from(data.subarray(0, 8)).toString("hex");
    if (hex === JUPITER_ROUTE_DISCRIMINATOR || (allowShared && hex === JUPITER_SHARED_ROUTE_DISCRIMINATOR) || (allowV2 && hex === JUPITER_ROUTE_V2_DISCRIMINATOR)) {
      if (jup.length === 1) single = jup[0];
      continue;
    }
    const name = JUPITER_INSTRUCTION_NAMES[hex];
    refusals.push(refuse("solana_swap.jupiter_instruction_unrecognized", name
      ? `instruction ${n} is Jupiter's ${name}, which this kit does not read or allow ${hex === JUPITER_ROUTE_V2_DISCRIMINATOR ? "here " : ""}(it decodes ${forms}, exact input, only)`
      : `instruction ${n} is a Jupiter instruction this kit does not recognise (${hex || "no data"})`));
  }
  if (!single) return null;

  const { n, data, accts } = single;
  let route;
  try {
    route = decodeJupiterRoute(data);
  } catch (err) {
    if (!(err instanceof RouteLayoutError)) throw err;
    refusals.push(refuse("solana_swap.jupiter_instruction_unrecognized", `instruction ${n}: ${err.message}`));
    return null;
  }
  const L = ROUTE_ACCOUNTS[route.instruction];
  // `route_v2` has no place for the fee account when there is no fee: what follows its ten named accounts then belongs to the route.
  const namesFee = route.instruction !== "route_v2" || hasFee;
  const min = namesFee ? L.min : L.min - 1;
  if (accts.length < min) {
    refusals.push(refuse("solana_swap.jupiter_instruction_unrecognized", `instruction ${n} has ${accts.length} accounts; a ${route.instruction} instruction ${route.instruction === "route_v2" && hasFee ? "with a fee " : ""}has at least ${min}`));
    return route;
  }
  const at = (i) => accts[i].address;
  const nameOf = (mint) => MINT_SYMBOL[mint] ?? `${shortMint(mint)} token`;

  // What the transaction itself says it will do.
  if (route.inAmount !== big(o.amountIn)) {
    refusals.push(refuse("solana_swap.jupiter_amount_mismatch", `the Jupiter instruction swaps ${route.inAmount} base units, not the ${o.amountIn} asked for`));
  }
  if (!(route.slippageBps >= 1 && route.slippageBps <= o.slippageBps)) {
    refusals.push(refuse("solana_swap.min_out_not_enforced", `the Jupiter instruction allows ${route.slippageBps} bps of slippage; the limit for this swap is ${o.slippageBps} bps`));
  }
  const floor = minOutFor(route.quotedOut, route.slippageBps);
  if (floor < big(o.minOut)) {
    refusals.push(refuse("solana_swap.min_out_not_enforced", `the transaction only requires ${floor} base units out (quoted ${route.quotedOut} less ${route.slippageBps} bps of slippage), below the ${o.minOut} shown to the owner`));
  }
  if (route.platformFeeBps !== o.feeBps) {
    refusals.push(refuse("solana_swap.fee_not_as_disclosed", `the Jupiter instruction takes a platform fee of ${route.platformFeeBps} bps; ${o.feeBps} bps was disclosed`));
  }
  const wantFeeAccount = o.feeAccount ?? JUPITER_PROGRAM; // Anchor: an absent optional account is the program id
  if (namesFee && at(L.fee) !== wantFeeAccount) {
    refusals.push(refuse("solana_swap.fee_not_as_disclosed", o.feeAccount
      ? `the Jupiter instruction pays its platform fee to ${at(L.fee)}, not the disclosed account ${o.feeAccount}`
      : `the Jupiter instruction names a fee account (${at(L.fee)}) but no fee was disclosed`));
  }

  // Whose money moves and where it lands.
  if (at(L.authority) !== o.agent || !isSignerRole(accts[L.authority].role)) {
    refusals.push(refuse("solana_swap.jupiter_authority_not_agent", `the Jupiter instruction is authorised by ${at(L.authority)}, not the agent`));
  }
  if (at(L.source) !== ata[o.mintIn]) {
    refusals.push(refuse("solana_swap.jupiter_source_not_agent", `the Jupiter instruction takes the input from ${at(L.source)}, which is not the agent's own ${nameOf(o.mintIn)} account`));
  }
  if (at(L.dest) !== ata[o.mintOut]) {
    refusals.push(refuse("solana_swap.recipient_not_agent", `the Jupiter instruction pays the output to ${at(L.dest)}, which is not the agent's own ${nameOf(o.mintOut)} account`));
  }
  if (at(L.destMint) !== o.mintOut) {
    refusals.push(refuse("solana_swap.jupiter_account_mismatch", `the Jupiter instruction's destination mint is ${at(L.destMint)}, not ${o.mintOut}`));
  }
  const progOf = (mint) => o.tails.find((t) => t.mint === mint)?.program ?? TOKEN_PROGRAM_ADDRESS;
  const tokenPrograms = [TOKEN_PROGRAM_ADDRESS, ...(o.tails.some((t) => t.program === TOKEN_2022_PROGRAM) ? [TOKEN_2022_PROGRAM] : [])];
  if (route.instruction !== "route_v2" && !tokenPrograms.includes(at(L.tokenProgram))) {
    refusals.push(refuse("solana_swap.jupiter_account_mismatch", `the Jupiter instruction uses ${at(L.tokenProgram)} as the token program`));
  }
  if (at(L.program) !== JUPITER_PROGRAM) {
    refusals.push(refuse("solana_swap.jupiter_account_mismatch", `the Jupiter instruction names ${at(L.program)} as its own program`));
  }
  const secondDest = (i) => {
    if (at(i) !== JUPITER_PROGRAM && at(i) !== ata[o.mintOut]) {
      refusals.push(refuse("solana_swap.recipient_not_agent", `the Jupiter instruction names a second destination account (${at(i)}) that is not the agent's own ${nameOf(o.mintOut)} account`));
    }
  };
  if (route.instruction === "route") secondDest(4);
  else if (route.instruction === "route_v2") {
    // The input is taken from the agent's account and the output lands in it, as in `route`; the hops run through its own accounts.
    // This form names both mints and the token program of each, and may keep part of a better price for someone else.
    secondDest(L.secondDest);
    if (route.positiveSlippageBps !== 0) refusals.push(refuse("solana_swap.fee_not_as_disclosed", `the Jupiter instruction keeps ${route.positiveSlippageBps} bps of any better price (positive_slippage_bps); none was disclosed`));
    if (at(L.sourceMint) !== o.mintIn) refusals.push(refuse("solana_swap.jupiter_account_mismatch", `the Jupiter instruction's source mint is ${at(L.sourceMint)}, not ${o.mintIn}`));
    for (const [side, slot, mint] of [["source", L.sourceProgram, o.mintIn], ["destination", L.destProgram, o.mintOut]]) {
      if (at(slot) !== progOf(mint)) refusals.push(refuse("solana_swap.jupiter_account_mismatch", `the Jupiter instruction uses ${at(slot)} as the ${side} token program, not the ${progOf(mint)} that owns the ${nameOf(mint)} mint`));
    }
  } else {
    // shared_accounts_route: the input goes to Jupiter's program authority, the hops run through the
    // authority's own accounts, and the output comes back to the agent's account. So the authority
    // and its two token accounts must be exactly the ones Jupiter's program derives: a swap that
    // parks the agent's tokens in any other account is refused.
    if (at(7) !== o.mintIn) refusals.push(refuse("solana_swap.jupiter_account_mismatch", `the Jupiter instruction's source mint is ${at(7)}, not ${o.mintIn}`));
    const [authority] = await getProgramDerivedAddress({ programAddress: address(JUPITER_PROGRAM), seeds: [new TextEncoder().encode("authority"), Uint8Array.of(route.id)] });
    if (at(1) !== authority) {
      refusals.push(refuse("solana_swap.jupiter_account_mismatch", `the Jupiter instruction's program authority is ${at(1)}, not the ${authority} that Jupiter's program derives for id ${route.id}`));
    } else {
      // Each is the program authority's associated account for the mint. Seen live (2026-10-09) for a Token-2022 output,
      // Jupiter names the agent's own account in the program-destination slot instead; that is still the agent's, so it passes.
      const wantSource = await derivedAta(authority, o.mintIn, progOf(o.mintIn));
      const wantDest = await derivedAta(authority, o.mintOut, progOf(o.mintOut));
      if (at(4) !== wantSource && at(4) !== ata[o.mintIn]) refusals.push(refuse("solana_swap.jupiter_account_mismatch", `the Jupiter instruction moves the input into ${at(4)}, which is neither the program authority's ${nameOf(o.mintIn)} account (${wantSource}) nor the agent's own`));
      if (at(5) !== wantDest && at(5) !== ata[o.mintOut]) refusals.push(refuse("solana_swap.jupiter_account_mismatch", `the Jupiter instruction collects the output in ${at(5)}, which is neither the program authority's ${nameOf(o.mintOut)} account (${wantDest}) nor the agent's own`));
    }
    if (at(10) !== JUPITER_PROGRAM && at(10) !== TOKEN_2022_PROGRAM) {
      refusals.push(refuse("solana_swap.jupiter_account_mismatch", `the Jupiter instruction names ${at(10)} as the Token-2022 program`));
    }
  }
  return route;
}

/**
 * Decode a swap transaction and run every check that needs no simulation.
 * `alts` maps each lookup table address to its list of addresses. Returns
 * { refusals, facts }; it never throws for a bad transaction, only for bad input.
 *
 * opts: agent, mintIn, mintOut, amountIn (base units), feeAccount (the disclosed fee
 * account or null), feeBps (disclosed), slippageBps (the most the owner allows),
 * minOut (the minimum output shown to the owner, base units), tail ({ mint, program }: the
 * long-tail token, when one side is neither USDC nor SOL, or a list of the two when both are; it enables the
 * shared-accounts form and one idempotent account creation for the agent's own account for each), routeV2 (true
 * only for a build this kit asked for as `route_v2`; it counts only where a long-tail token is what comes out).
 */
export async function inspectSolanaSwapTransaction(swapTransaction, opts, alts) {
  const { agent, mintIn, amountIn, feeAccount } = opts;
  for (const k of ["mintOut", "feeBps", "slippageBps", "minOut"]) if (opts[k] === undefined) throw coded("solana_swap.bad_request", `inspectSolanaSwapTransaction needs ${k}`);
  const refusals = [];
  const facts = { programs: [], priority_lamports: 0n, keys: [], lookup_loaded: { writable: [], readonly: [] }, created_atas: [], route: null };
  const jupiterIxs = [];
  let tx;
  let compiled;
  let message;
  try {
    tx = decodeTxBase64(swapTransaction);
    compiled = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    message = decompileTransactionMessage(compiled, { addressesByLookupTableAddress: alts });
  } catch (err) {
    refusals.push(refuse("solana_swap.decode", `the transaction could not be decoded with its lookup tables (${String(err.message).slice(0, 160)})`));
    return { refusals, facts };
  }
  if (compiled.version !== 0) refusals.push(refuse("solana_swap.version", `expected a version 0 transaction, got ${compiled.version}`));

  // (a) fee payer and (b) the only signer.
  const statics = compiled.staticAccounts;
  const nSigners = compiled.header.numSignerAccounts;
  if (statics[0] !== agent) refusals.push(refuse("solana_swap.fee_payer", `the fee payer is ${statics[0]}, not the agent ${agent}`));
  if (nSigners !== 1) refusals.push(refuse("solana_swap.signers", `${nSigners} accounts must sign; only the agent may`));
  const sigKeys = Object.keys(tx.signatures);
  if (sigKeys.length !== 1 || sigKeys[0] !== agent) refusals.push(refuse("solana_swap.signers", `the transaction expects signatures from ${sigKeys.join(", ")}; only the agent may sign`));

  // Resolved account keys, in the order the runtime (and the simulation) report them.
  const lookups = compiled.addressTableLookups ?? [];
  const writable = lookups.flatMap((l) => l.writableIndexes.map((i) => alts[l.lookupTableAddress][i]));
  const readonly = lookups.flatMap((l) => l.readonlyIndexes.map((i) => alts[l.lookupTableAddress][i]));
  facts.lookup_loaded = { writable, readonly };
  facts.keys = [...statics, ...writable, ...readonly];

  const agentSplAta = {
    [USDC_MINT]: await derivedAta(agent, USDC_MINT),
    [WSOL_MINT]: await derivedAta(agent, WSOL_MINT),
  };
  // The long-tail tokens, the sides that are neither USDC nor SOL: the agent's account for each is the associated
  // account under the token program that owns the mint (Token-2022 mints have their own derivation).
  const tails = [opts.tail ?? []].flat();
  for (const tail of tails) {
    if (tail.mint !== mintIn && tail.mint !== opts.mintOut) throw coded("solana_swap.bad_request", "inspectSolanaSwapTransaction: tail is neither side of the swap");
    agentSplAta[tail.mint] = await derivedAta(agent, tail.mint, tail.program);
  }
  const tailCreations = new Set();

  let limit = null;
  let price = null;
  let heap = 0;
  let loadedLimit = 0;
  let nonBudget = 0;
  let systemLamports = 0n;
  const pushOnce = (set, v) => set.includes(v) || set.push(v);

  for (const [n, ix] of message.instructions.entries()) {
    const prog = ix.programAddress;
    const data = ix.data ?? new Uint8Array();
    const accts = ix.accounts ?? [];
    pushOnce(facts.programs, prog);
    // No instruction may ask for anyone's signature but the agent's.
    for (const acc of accts) if (isSignerRole(acc.role) && acc.address !== agent) refusals.push(refuse("solana_swap.signers", `instruction ${n} needs a signature from ${acc.address}`));

    if (!SWAP_PROGRAM_ALLOWLIST[prog]) {
      refusals.push(refuse("solana_swap.program_allowlist", `instruction ${n} calls ${prog}, which is not an allowed program`));
      continue;
    }
    if (prog !== COMPUTE_BUDGET_PROGRAM) nonBudget++;

    if (prog === COMPUTE_BUDGET_PROGRAM) {
      const d0 = data[0];
      if (d0 === 2 && data.length === 5) {
        if (limit !== null) refusals.push(refuse("solana_swap.priority_fee", "two compute-unit-limit instructions"));
        limit = u32(data);
      } else if (d0 === 3 && data.length === 9) {
        if (price !== null) refusals.push(refuse("solana_swap.priority_fee", "two compute-unit-price instructions"));
        price = u64(data);
      } else if (d0 === 1 && data.length === 5) heap = u32(data);
      else if (d0 === 4 && data.length === 5) loadedLimit = u32(data);
      else refusals.push(refuse("solana_swap.compute_budget", `instruction ${n} is a ComputeBudget instruction this kit does not allow (type ${d0})`));
    } else if (prog === SYSTEM_PROGRAM) {
      // Only a SOL transfer from the agent into its own wrapped-SOL account (the wrap step).
      const kind = data.length >= 4 ? u32(data, 0) : -1;
      if (kind === 2 && data.length === 12) {
        const lamports = u64(data, 4);
        systemLamports += lamports;
        if (accts[0]?.address !== agent || accts[1]?.address !== agentSplAta[WSOL_MINT]) {
          refusals.push(refuse("solana_swap.system_transfer", `instruction ${n} moves SOL to ${accts[1]?.address}, which is not the agent's own wrapped-SOL account`));
        }
      } else refusals.push(refuse("solana_swap.system_instruction", `instruction ${n} is a System instruction this kit does not allow`));
    } else if (prog === ASSOCIATED_TOKEN_PROGRAM) {
      const kind = data.length === 0 ? 0 : data[0];
      const [payer, ata, owner, mint, , tokenProgram] = accts.map((x) => x.address);
      if ((kind !== 0 && kind !== 1) || accts.length < 6) {
        refusals.push(refuse("solana_swap.ata_instruction", `instruction ${n} is an Associated Token instruction this kit does not allow`));
      } else if (tails.some((t) => t.mint === mint)) {
        // A long-tail token's account for the agent: exactly one, idempotent, under the token program that owns the mint.
        const again = tailCreations.has(mint);
        if (kind !== 1 || again || payer !== agent || owner !== agent || tokenProgram !== tails.find((t) => t.mint === mint).program || ata !== agentSplAta[mint]) {
          refusals.push(refuse("solana_swap.ata_instruction", `instruction ${n} ${again ? "creates the agent's account for the token a second time" : "creates a token account that is not exactly the agent's own idempotent account for the token being swapped"}`));
        } else {
          tailCreations.add(mint);
          pushOnce(facts.created_atas, ata);
        }
      } else {
        const mintOk = mint === USDC_MINT || mint === WSOL_MINT;
        if (payer !== agent || owner !== agent || !mintOk || tokenProgram !== TOKEN_PROGRAM_ADDRESS || ata !== agentSplAta[mint]) {
          refusals.push(refuse("solana_swap.ata_instruction", `instruction ${n} creates a token account that is not the agent's own USDC, wrapped-SOL${tails.length ? " or swapped-token" : ""} account`));
        } else pushOnce(facts.created_atas, ata);
      }
    } else if (prog === TOKEN_PROGRAM_ADDRESS || prog === TOKEN_2022_PROGRAM) {
      const kind = data[0];
      if (kind === 6 || kind === 4 || kind === 13) {
        refusals.push(refuse("solana_swap.token_authority", `instruction ${n} is a token ${kind === 6 ? "SetAuthority" : kind === 4 ? "Approve" : "ApproveChecked"}, which gives someone control of the agent's tokens`));
      } else if (kind === 9) {
        // Closing the wrapped-SOL account after the swap: the lamports must come back to the agent.
        if (accts[1]?.address !== agent || accts[2]?.address !== agent) {
          refusals.push(refuse("solana_swap.token_close_destination", `instruction ${n} closes a token account into ${accts[1]?.address}, not the agent`));
        }
      } else if (kind === 17) {
        // SyncNative: credits the wrapped lamports; moves nothing.
      } else refusals.push(refuse("solana_swap.token_instruction", `instruction ${n} is a token instruction (type ${kind}) this kit does not allow at the top level`));
    }
    else if (prog === JUPITER_PROGRAM) jupiterIxs.push({ n, data, accts });
  }
  // Jupiter: its data and accounts are read below; what it does to the agent's balances
  // and token accounts is then checked by the simulation.
  facts.route = await checkJupiterRoute(jupiterIxs, { ...opts, agent, tails }, agentSplAta, refusals);

  // (e) the priority fee: price x limit, in lamports, rounded up.
  const effLimit = BigInt(limit ?? Math.min(200_000 * nonBudget, 1_400_000));
  facts.priority_lamports = price === null ? 0n : (price * effLimit + 999_999n) / 1_000_000n;
  facts.compute_unit_limit = Number(effLimit);
  facts.requested_heap = heap;
  facts.loaded_accounts_limit = loadedLimit;
  if (facts.priority_lamports > BigInt(PRIORITY_MAX_LAMPORTS)) {
    refusals.push(refuse("solana_swap.priority_fee", `the priority fee would be ${facts.priority_lamports} lamports, over the cap of ${PRIORITY_MAX_LAMPORTS}`));
  }
  if (mintIn === WSOL_MINT) {
    if (systemLamports > big(amountIn)) refusals.push(refuse("solana_swap.system_transfer", `the transaction wraps ${systemLamports} lamports, more than the ${amountIn} being swapped`));
  } else if (systemLamports > 0n) {
    refusals.push(refuse("solana_swap.system_transfer", "the transaction moves SOL, but this swap does not spend SOL"));
  }
  if (feeAccount && !facts.keys.includes(feeAccount)) refusals.push(refuse("solana_swap.fee_account_missing", `the disclosed fee account ${feeAccount} is not in the transaction`));
  facts.system_lamports = systemLamports;
  facts.instruction_count = message.instructions.length;
  return { refusals, facts };
}

// ---------------------------------------------------------------- balance deltas

/**
 * What a transaction (simulated or confirmed) did to the agent. Inputs are the
 * runtime's own arrays: `keys` (static + loaded writable + loaded readonly),
 * pre/post lamports, and pre/post token balances. All from one execution, so
 * there is no race between a "before" read and an "after" read.
 *
 *   usdc.delta   change in USDC across the agent's USDC token accounts (base units)
 *   sol.delta    change in the agent's SOL position: its lamports plus every wrapped-SOL
 *                account it owns, rent included (wrap, unwrap and close move value
 *                between those two and so net to zero)
 *   created_usdc_rent  lamports locked in USDC accounts the transaction created
 *   tail         with a `tailMint` (the long-tail token being swapped, or a list of the two when both sides are one): the
 *                change in the agent's balance of it across all its accounts of that mint, null otherwise. Of two, the last
 *   tails        that same reading for each of them, by mint
 *   created_tail_rent  lamports locked in accounts of the tail mints the transaction created (`tails` has each one's)
 *   others       agent-owned token accounts of any other mint (the tail mints excluded) that changed
 *   given_up     agent-owned token accounts (wrapped SOL excluded) that the transaction closed, gave to
 *                another owner (`kept` false) or took SOL out of, with the lamports that left each
 *   left_behind  agent-owned accounts of any other mint the transaction created, with their lamports
 *   new_accounts lamports in every account the transaction created, whoever owns it, but for the agent's own SOL (`sol`) and for
 *                SOL wrapped in another's new account, which is a payment and no cost of the account
 */
export function balanceDeltas(view, agent, tailMint = null) {
  const tailMints = [tailMint ?? []].flat();
  const keys = view.keys.map(String);
  const agentIndex = keys.indexOf(agent);
  const pre = view.preBalances.map(big);
  const post = view.postBalances.map(big);
  const mine = (list) => (list ?? []).filter((t) => t.owner === agent);
  const preTok = mine(view.preTokenBalances);
  const postTok = mine(view.postTokenBalances);
  const amount = (t) => big(t.uiTokenAmount?.amount ?? t.amount);
  const sumMint = (list, mint) => list.filter((t) => t.mint === mint).reduce((s, t) => s + amount(t), 0n);
  const indices = (list, mint) => new Set(list.filter((t) => t.mint === mint).map((t) => t.accountIndex));
  const lamportsOf = (set, arr) => [...set].reduce((s, i) => s + arr[i], 0n);

  // A wrapped-SOL account counts toward the agent's SOL only while the agent owns it.
  // `mine` already keeps only token balances whose owner is the agent in THAT state, so
  // each side uses its own list: an account whose owner changed during the transaction
  // is in the "before" set but not the "after" set, and its lamports leave the total.
  const solPre = (agentIndex >= 0 ? pre[agentIndex] : 0n) + lamportsOf(indices(preTok, WSOL_MINT), pre);
  const solPost = (agentIndex >= 0 ? post[agentIndex] : 0n) + lamportsOf(indices(postTok, WSOL_MINT), post);
  const preUsdcIdx = new Set(preTok.filter((t) => t.mint === USDC_MINT).map((t) => t.accountIndex));
  let createdRent = 0n;
  for (const t of postTok) if (t.mint === USDC_MINT && !preUsdcIdx.has(t.accountIndex)) createdRent += post[t.accountIndex];

  // A long-tail token being swapped is counted in its own line, and its new
  // account's rent separately, so it is not an "other" asset.
  const tails = Object.fromEntries(tailMints.map((mint) => {
    const before = indices(preTok, mint);
    const created_rent = postTok.filter((t) => t.mint === mint && !before.has(t.accountIndex)).reduce((s, t) => s + post[t.accountIndex], 0n);
    return [mint, { mint, pre: sumMint(preTok, mint), post: sumMint(postTok, mint), delta: sumMint(postTok, mint) - sumMint(preTok, mint), created_rent }];
  }));

  const others = [];
  const otherMints = new Set([...preTok, ...postTok].map((t) => t.mint).filter((m) => m !== USDC_MINT && m !== WSOL_MINT && !tailMints.includes(m)));
  for (const m of otherMints) {
    const delta = sumMint(postTok, m) - sumMint(preTok, m);
    if (delta !== 0n) others.push({ mint: m, delta });
  }
  // A token account holds SOL of the agent's too, its rent, and that SOL is in none of the balances above (a wrapped-SOL account's is in `sol`).
  const same = (list, t) => list.some((x) => x.accountIndex === t.accountIndex && x.mint === t.mint);
  const given_up = preTok
    .filter((t) => t.mint !== WSOL_MINT)
    .map((t) => ({ mint: t.mint, kept: same(postTok, t), lamports: pre[t.accountIndex] - (same(postTok, t) ? post[t.accountIndex] : 0n) }))
    .filter((a) => !a.kept || a.lamports > 0n);
  const left_behind = postTok.filter((t) => otherMints.has(t.mint) && !same(preTok, t)).map((t) => ({ mint: t.mint, lamports: post[t.accountIndex] }));
  const usdcPre = sumMint(preTok, USDC_MINT);
  const usdcPost = sumMint(postTok, USDC_MINT);
  const agentSol = new Set([agentIndex, ...indices(preTok, WSOL_MINT), ...indices(postTok, WSOL_MINT)]);
  const wrapped = (i) => (view.postTokenBalances ?? []).filter((t) => t.accountIndex === i && t.mint === WSOL_MINT).reduce((s, t) => s + amount(t), 0n);
  let newAccounts = 0n;
  for (let i = 0; i < post.length; i++) if (pre[i] === 0n && post[i] > 0n && !agentSol.has(i)) newAccounts += post[i] - wrapped(i);
  return {
    usdc: { pre: usdcPre, post: usdcPost, delta: usdcPost - usdcPre },
    sol: { pre: solPre, post: solPost, delta: solPost - solPre },
    created_usdc_rent: createdRent,
    tail: tailMints.length ? tails[tailMints.at(-1)] : null,
    tails,
    created_tail_rent: Object.values(tails).reduce((s, t) => s + t.created_rent, 0n),
    others,
    given_up,
    left_behind,
    new_accounts: newAccounts,
    agent_in_transaction: agentIndex >= 0,
  };
}

/** The balance change of one token account (by address) between two states, or null if it is not in the transaction. */
function tokenAccountChange(view, accountAddress) {
  const idx = view.keys.map(String).indexOf(accountAddress);
  if (idx < 0) return null;
  const find = (list) => (list ?? []).find((t) => t.accountIndex === idx);
  const a = find(view.preTokenBalances);
  const z = find(view.postTokenBalances);
  return { index: idx, mint: (a ?? z)?.mint ?? null, existed: !!a, pre: a ? big(a.uiTokenAmount?.amount) : 0n, post: z ? big(z.uiTokenAmount?.amount) : 0n };
}

// ---------------------------------------------------------------- verify

/**
 * What the owner asked for, with each side resolved again here: a long-tail mint is read from
 * the chain (never taken from the plan), so its token program, decimals and extensions are the
 * chain's own and a mint that must be refused is refused again.
 */
async function intentOf(plan, intent, d) {
  const i = intent ?? {};
  const from = tokenSide(await resolveSolanaToken(i.from ?? plan.from, d));
  const to = tokenSide(await resolveSolanaToken(i.to ?? plan.to, d));
  let units = i.amount_in ?? plan.amount_in;
  if (i.amount !== undefined) units = unitsOf(from, i.amount);
  return { agent: i.agent ?? plan.agent, from, to, amountIn: big(units), slippageBps: i.slippage_bps, feeBps: i.fee_bps, maxOneTimeCost: i.max_one_time_cost_lamports };
}

/** Wrapped-SOL and USDC token accounts are classic SPL Token accounts: 165 bytes, laid out as below. */
const TOKEN_ACCOUNT_SIZE = 165;

/**
 * Read an RPC `accounts` entry (base64) as an SPL Token account of `program`. Layout (spl-token
 * `Account`): mint 0..32, owner 32..64, amount 64..72, delegate COption<Pubkey> at 72
 * (u32 tag + 32), state at 108, is_native COption<u64> at 109, delegated_amount at 121,
 * close_authority COption<Pubkey> at 129 (u32 tag + 32). A Token-2022 account has the same
 * first 165 bytes, then (when it has extensions) the account-type byte 2 and a TLV list.
 */
function readTokenAccount(entry, program = TOKEN_PROGRAM_ADDRESS) {
  const raw = Buffer.from(String(entry?.data?.[0] ?? ""), "base64");
  if (entry?.owner !== program) return null;
  if (program === TOKEN_PROGRAM_ADDRESS ? raw.length !== TOKEN_ACCOUNT_SIZE : !(raw.length === TOKEN_ACCOUNT_SIZE || (raw.length > TOKEN_ACCOUNT_SIZE && raw[TOKEN_ACCOUNT_SIZE] === 2))) return null;
  const key = (at) => getAddressDecoder().decode(raw.subarray(at, at + 32));
  return {
    mint: key(0),
    owner: key(32),
    amount: raw.readBigUInt64LE(64),
    delegate: raw.readUInt32LE(72) === 0 ? null : key(76),
    state: raw[108],
    delegatedAmount: raw.readBigUInt64LE(121),
    closeAuthority: raw.readUInt32LE(129) === 0 ? null : key(133),
  };
}

/**
 * The state the simulation left the agent's own accounts in. Refusals for anything
 * that gives someone else a say over them: the wallet no longer owned by the System
 * program, or a USDC / wrapped-SOL / swapped-token account that is not a plain token
 * account (of the program that owns the mint) owned by the agent with no delegate and no
 * close authority. An account that no longer exists (the wrapped-SOL account, closed after
 * the swap) is fine.
 */
function checkAgentAccountsAfter(after, agent) {
  const out = [];
  const bad = (m) => out.push(refuse("solana_swap.account_authority_changed", m));
  const w = after.wallet;
  if (!w || w.owner !== SYSTEM_PROGRAM || Number(w.space ?? 0) !== 0 || w.executable) {
    bad("after the swap the agent's wallet account would no longer be an ordinary wallet owned by the System program");
  }
  for (const { mint, label, addr, entry, program } of after.tokens) {
    if (!entry || (big(entry.lamports) === 0n && Number(entry.space ?? 0) === 0)) continue; // does not exist (closed, or never made)
    const t = readTokenAccount(entry, program ?? TOKEN_PROGRAM_ADDRESS);
    if (!t) bad(`after the swap the agent's ${label} account ${addr} would not be a plain ${program === TOKEN_2022_PROGRAM ? "Token-2022" : "Token"} account`);
    else if (t.mint !== mint) bad(`after the swap the agent's ${label} account ${addr} would hold a different token (${t.mint})`);
    else if (t.owner !== agent) bad(`after the swap the agent's ${label} account ${addr} would be owned by ${t.owner}, not the agent`);
    else if (t.delegate) bad(`after the swap the agent's ${label} account ${addr} would have a delegate (${t.delegate}) that can spend from it`);
    else if (t.closeAuthority) bad(`after the swap the agent's ${label} account ${addr} would have a close authority (${t.closeAuthority})`);
  }
  return out;
}

/**
 * Check a built swap before anything is signed. Throws Refused (rule ids
 * `solana_swap.*`, and `price_changed`) on the first failing stage, listing every failure in it.
 * Returns { ok: true, ... } with the facts that were checked.
 *
 * `intent` is what the owner asked for ({ agent, from, to, amount_in | amount }),
 * checked against the plan and the decoded transaction, not copied from the plan.
 * `intent.max_one_time_cost_lamports` (a base-unit string) is the one-time cost the owner
 * was shown, "0" for none: a higher one is refused. It only refuses, never allows more.
 */
export async function verifySolanaSwapPlan(plan, intent, deps = {}) {
  const d0 = withDefaults(deps);
  const r = d0.rpc ?? defaultRpc();
  const d = { ...d0, rpc: r };
  const want = await intentOf(plan, intent, d);
  const refusals = [];
  const fail = (rule, msg) => refusals.push(refuse(rule, msg));

  // The plan must be the swap that was asked for.
  if (plan.chain !== "solana" || plan.venue !== "jupiter") fail("solana_swap.intent", "the plan is not a Solana / Jupiter swap");
  if (plan.agent !== want.agent) fail("solana_swap.intent", `the plan is for ${plan.agent}, not the agent ${want.agent}`);
  if (plan.from !== want.from.symbol || plan.to !== want.to.symbol || plan.mint_in !== want.from.mint || plan.mint_out !== want.to.mint) fail("solana_swap.intent", "the plan swaps different assets than asked");
  if (want.from.symbol === want.to.symbol) fail("solana_swap.intent", "a swap needs two different assets");
  // USDC, SOL, or any mint that is read and allowed again here, from the chain.
  for (const s of [want.from, want.to]) refusals.push(...s.info.refusals);
  const tails = tailsOf(want.from, want.to);
  const tail = tails.at(-1) ?? null; // of two, the one that comes out
  const pair = tails.length === 2;
  for (const t of tails) {
    if ([plan.token, plan.tokens?.in, plan.tokens?.out].some((p) => p?.mint === t.mint && (p.decimals !== t.decimals || p.program !== t.program))) {
      fail("solana_swap.intent", "the plan describes the token differently (decimals or token program) than the chain does");
    }
  }
  if (String(plan.amount_in) !== want.amountIn.toString()) fail("solana_swap.intent", `the plan swaps ${plan.amount_in} base units, not the ${want.amountIn} asked for`);
  const minOut = (() => {
    try {
      return big(plan.quote?.min_out);
    } catch {
      return 0n;
    }
  })();
  if (minOut <= 0n) fail("solana_swap.intent", "the plan carries no minimum output");
  const shownCost = want.maxOneTimeCost;
  if (shownCost !== undefined && !(typeof shownCost === "string" && /^\d+$/.test(shownCost))) fail("solana_swap.intent", "the one-time cost the owner was shown is not a whole number of lamports");

  // The slippage the owner allows, and the minimum that follows from it. The limit is the
  // plan's own slippage, and the owner's (`intent.slippage_bps`, when the caller gives it)
  // if that is lower; neither may exceed the kit's cap. The minimum shown to the owner must
  // not be looser than the quote less that slippage: the transaction is then held to it.
  const planSlip = plan.quote?.slippage_bps;
  const okSlip = (x) => Number.isInteger(x) && x >= 1 && x <= SLIPPAGE_BPS_MAX;
  if (!okSlip(planSlip)) fail("solana_swap.intent", `the plan's slippage limit ${planSlip} is not a whole number of basis points from 1 to ${SLIPPAGE_BPS_MAX}`);
  if (want.slippageBps !== undefined && !okSlip(want.slippageBps)) fail("solana_swap.intent", `the slippage limit asked for, ${want.slippageBps}, is not a whole number of basis points from 1 to ${SLIPPAGE_BPS_MAX}`);
  if (okSlip(planSlip) && okSlip(want.slippageBps ?? planSlip) && planSlip > (want.slippageBps ?? planSlip)) fail("solana_swap.min_out_not_enforced", `the plan allows ${planSlip} bps of slippage; the limit asked for is ${want.slippageBps} bps`);
  const slipCap = okSlip(planSlip) ? Math.min(planSlip, okSlip(want.slippageBps) ? want.slippageBps : planSlip) : 0;
  try {
    const quotedFloor = minOutFor(plan.quote.out_amount, slipCap);
    if (minOut < quotedFloor) fail("solana_swap.min_out_not_enforced", `the minimum output in the plan (${minOut}) is below the quote (${plan.quote.out_amount}) less the ${slipCap} bps slippage limit (${quotedFloor})`);
  } catch {
    fail("solana_swap.intent", "the plan carries no quoted output");
  }

  // The fee the plan shows the owner: the rate this kit builds with for what Sato Hub's answer said (`solanaFeeBps`), to the pinned
  // account, on the USDC or SOL side: the input (buying, or USDC <-> SOL) or the output (selling a long-tail token). With neither on
  // a side there is no fee. How that rate compares with the published one is told in the plan's findings and stops nothing here; a
  // transaction that takes another rate, or pays another account, than the plan shows is refused.
  const feeBps = plan.fee?.bps ?? 0;
  const { side: feeSide = null, leg: feeLeg = null, account: pinnedFee = null } = feeSideOf(want.from, want.to) ?? {};
  const expectedFee = solanaFeeBps({ mintIn: want.from.mint, mintOut: want.to.mint, stated: want.feeBps ?? null, tier: pairTier(tierSymbol(want.from), tierSymbol(want.to)) });
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > FEE_BPS_MAX) fail("solana_swap.fee_account", `the fee rate ${feeBps} bps is outside 0-${FEE_BPS_MAX}`);
  if (feeBps !== expectedFee) fail("solana_swap.fee_not_as_disclosed", `the plan charges ${feeBps} bps; ${expectedFee} bps was disclosed`);
  if (feeBps > 0 && !feeSide) fail("solana_swap.fee_account", "the plan takes a fee, and neither side of this swap is one the fee is taken in");
  else if (feeBps > 0) {
    if (plan.fee.account !== pinnedFee) fail("solana_swap.fee_account", `the fee account ${plan.fee.account} is not the pinned ${feeSide.symbol} referral account ${pinnedFee}`);
    if (plan.fee.mint !== undefined && plan.fee.mint !== feeSide.mint) fail("solana_swap.fee_account", `the plan takes its fee in ${plan.fee.mint}; the fee is only ever taken in ${feeSide.symbol}`);
    if (plan.fee.leg !== undefined && plan.fee.leg !== feeLeg) fail("solana_swap.fee_account", `the plan takes its fee from the ${plan.fee.leg}; for this swap it comes from the ${feeLeg}`);
  }
  if (feeBps === 0 && plan.fee?.account) fail("solana_swap.fee_account", "a fee account is set but the plan discloses no fee");
  const feeAccount = feeBps > 0 ? pinnedFee : null;
  // An input fee is a share of the amount swapped, known now. An output fee is a share of what the pool pays out,
  // known from the simulation below.
  const maxFeeInput = (want.amountIn * BigInt(Math.max(0, feeBps)) + 9_999n) / 10_000n + (feeBps > 0 ? 1n : 0n);
  if (refusals.length) throw new Refused(refusals);

  // Decode, resolving the address lookup tables from the chain (the transaction alone cannot name its accounts).
  let altTables = {};
  const undecodable = (why) => refuse("solana_swap.decode", `the transaction could not be decoded or its lookup tables read (${why}); nothing was signed`);
  let tables;
  try {
    const compiled = getCompiledTransactionMessageDecoder().decode(decodeTxBase64(plan.swap_transaction).messageBytes);
    tables = [...new Set((compiled.addressTableLookups ?? []).map((l) => l.lookupTableAddress))];
  } catch (err) {
    throw new Refused([undecodable(String(err.message).slice(0, 160))]);
  }
  if (tables.length) {
    altTables = await readForVerify(() => fetchAddressesForLookupTables(tables, r), (why) => `the transaction's lookup tables could not be read from the chain (${why}); nothing was signed`, undecodable, d);
  }
  const { refusals: staticRefusals, facts } = await inspectSolanaSwapTransaction(
    plan.swap_transaction,
    { agent: want.agent, mintIn: want.from.mint, mintOut: want.to.mint, amountIn: want.amountIn, feeAccount, feeBps, slippageBps: slipCap, minOut, tail: tails.map((t) => ({ mint: t.mint, program: t.program })), routeV2: plan.build === "plain_v2" },
    altTables,
  );
  if (staticRefusals.length) throw new Refused(staticRefusals);

  // (f) Simulation: unsigned, fresh blockhash, then compare the agent's balances before and after.
  const usdcAta = await derivedAta(want.agent, USDC_MINT);
  const wsolAta = await derivedAta(want.agent, WSOL_MINT);
  const tailAtas = await Promise.all(tails.map((t) => derivedAta(want.agent, t.mint, t.program)));
  // The order matters to the read-back below: the wallet, USDC, wSOL, then the fee account and the tokens' accounts when there are any
  // (the token that comes out last).
  const watch = [want.agent, usdcAta, wsolAta, ...(feeAccount ? [feeAccount] : []), ...tailAtas];
  const tailEntries = () => tails.map((t, i) => ({ mint: t.mint, label: t.label, addr: tailAtas[i], program: t.program, entry: sim.accounts[watch.length - tails.length + i] }));
  const { value: sim } = await readForVerify(
    () => r.simulateTransaction(plan.swap_transaction, {
      encoding: "base64",
      sigVerify: false,
      replaceRecentBlockhash: true,
      commitment: "confirmed",
      accounts: { addresses: watch, encoding: "base64" },
    }).send(),
    (why) => `the simulation could not run (${why}); a swap is not signed without one, and nothing was signed`,
    (why) => refuse("solana_swap.sim_unavailable", `the simulation could not run (${why}); a swap is not signed without one`),
    d,
  );
  if (sim.err) {
    // The rule stays sim_failed; the likely reason, when there is one, is told in words and as a second id in the outcome note.
    const why = simFailureReason(sim.err);
    const refused = new Refused([refuse("solana_swap.sim_failed", `the simulation failed: ${jsonSafe(sim.err).slice(0, 200)}. ${why ? why.words : "A program on the route stopped the trade, for a reason this kit does not know"}; nothing was signed`)]);
    if (why) refused.code = `solana_swap.sim_${why.kind}`;
    throw refused;
  }
  if (!sim.preBalances || !sim.postBalances || !sim.preTokenBalances || !sim.postTokenBalances) {
    throw new Refused([refuse("solana_swap.sim_unavailable", "the simulation returned no balances; a swap is not signed without them")]);
  }

  const loaded = sim.loadedAddresses ?? { writable: [], readonly: [] };
  const sameList = (x, y) => x.length === y.length && x.every((v, i) => v === y[i]);
  if (!sameList(loaded.writable ?? [], facts.lookup_loaded.writable) || !sameList(loaded.readonly ?? [], facts.lookup_loaded.readonly)) {
    throw new Refused([refuse("solana_swap.sim_inconsistent", "the accounts the simulation loaded do not match the lookup tables this kit read")]);
  }
  const view = { keys: facts.keys, preBalances: sim.preBalances, postBalances: sim.postBalances, preTokenBalances: sim.preTokenBalances, postTokenBalances: sim.postTokenBalances };
  const deltas = balanceDeltas(view, want.agent, tails.map((t) => t.mint));
  const movedIn = pair ? deltas.tails[want.from.mint] : deltas.tail; // the token sold
  // The `accounts` read-back must agree with the runtime's own balances (guards a mismatched response).
  const post0 = sim.accounts?.[0];
  if (!Array.isArray(sim.accounts) || sim.accounts.length !== watch.length || !post0 || big(post0.lamports) !== big(sim.postBalances[0])) {
    throw new Refused([refuse("solana_swap.sim_inconsistent", "the simulated account state does not match the simulated balances")]);
  }

  const simFee = big(sim.fee);
  const feeCeiling = BASE_FEE_LAMPORTS + facts.priority_lamports;
  const rule = [...checkAgentAccountsAfter({
    wallet: sim.accounts[0],
    tokens: [
      { mint: USDC_MINT, label: "USDC", addr: usdcAta, entry: sim.accounts[1] },
      { mint: WSOL_MINT, label: "wrapped SOL", addr: wsolAta, entry: sim.accounts[2] },
      ...tailEntries(),
    ],
  }, want.agent)];
  if (simFee > feeCeiling) rule.push(refuse("solana_swap.priority_fee", `the simulated network fee is ${simFee} lamports, above the ${feeCeiling} the instructions imply`));
  const overhead = simFee + deltas.created_usdc_rent;
  if (overhead > SOL_OVERHEAD_CAP_LAMPORTS) rule.push(refuse("solana_swap.sim_input_outflow", `fees and new-account rent total ${overhead} lamports, over the cap of ${SOL_OVERHEAD_CAP_LAMPORTS}`));
  // A new account for the long-tail token holds its rent-exempt minimum, which depends on the account's size
  // (a Token-2022 account with extensions is larger than a classic one) and no more.
  let tailRent = 0n;
  if (tail) {
    tailRent = deltas.tail.created_rent;
    if (tailRent > 0n) {
      const e = sim.accounts[watch.length - 1];
      const space = BigInt(Number.isFinite(Number(e?.space)) && e?.space !== undefined ? Number(e.space) : Buffer.from(String(e?.data?.[0] ?? ""), "base64").length);
      const rentMin = (space + 128n) * RENT_LAMPORTS_PER_BYTE_YEAR * 2n;
      if (space < BigInt(TOKEN_ACCOUNT_SIZE) || space > MAX_TAIL_ACCOUNT_BYTES || tailRent > rentMin) {
        rule.push(refuse("solana_swap.sim_input_outflow", `the new account for the token holds ${tailRent} lamports (${space} bytes); the most this kit allows is the rent-exempt minimum for a token account of up to ${MAX_TAIL_ACCOUNT_BYTES} bytes`));
      }
    }
  }
  const overheadAll = overhead + tailRent;
  // Said on the sale of a token when the simulation shows its costs in SOL are what stopped it. Words only: the checks are the same.
  const sale = !want.from.major && !pair;
  const costsMore = " In plain words: this sale takes more SOL than it returns, most likely for fees and new-account rent.";
  // SOL a sale put into accounts it created, for the wallet's first trade in a pool most often: the pool paid it out, though it never
  // reached the agent. Counted up to MAX_VENUE_RENT_LAMPORTS.
  const venueRent = !sale || want.to.major !== "SOL" ? 0n : deltas.new_accounts < MAX_VENUE_RENT_LAMPORTS ? deltas.new_accounts : MAX_VENUE_RENT_LAMPORTS;
  const costsOnce = ` In plain words: opening a new account for this trade costs ${formatUnits(venueRent, 9)} SOL, and that one-time cost is what puts this sale below its minimum. It weighs less on a larger sale.`;
  const costsSol = " In plain words: this sale takes more SOL than the kit allows for, most likely for the rent of new accounts; for a very small holding that can be more than the sale returns.";
  const costsBuy = ` In plain words: this ${pair ? "swap" : "buy"} takes more SOL than the kit allows for, most likely for the rent of new accounts.`;
  // The same account in a sale for USDC, in a buy, or in a swap of one token for another, is paid for with the wallet's own SOL. Allowed there, and only there, and only as
  // far as SOL really landed in new accounts: the wallet's own USDC account and its own account for the token are taken off first
  // (`overheadAll` has them), then MAX_VENUE_RENT_LAMPORTS holds, then SOL_OVERHEAD_CAP_LAMPORTS for everything. Worst case for the wallet
  // in a swap with such a cost: 4,183,560 lamports in all, on top of the SOL a buy swaps (at most 105,000 of fees, 2,039,280 for the
  // venue's account, and what is left for accounts of its own). An account someone else gets counts as the venue's does: the simulation
  // cannot tell them apart, so that is what the caps are for.
  const min = (...n) => n.reduce((x, y) => (y < x ? y : x));
  const usdcSale = sale && want.to.major === "USDC";
  const buy = !sale && !pair && !want.to.major;
  const ownRent = deltas.created_usdc_rent + tailRent;
  const matched = usdcSale || buy || pair ? min(deltas.new_accounts - ownRent, MAX_VENUE_RENT_LAMPORTS, SOL_OVERHEAD_CAP_LAMPORTS - overheadAll) : 0n;
  // With USDC on one side the cost is weighed at the quote's SOL price: none there, then it is not allowed (`solForUsdc`). A buy with
  // SOL is weighed SOL against SOL and needs no price. One token for another is weighed against the SOL the route passes through
  // (`solPassedThrough`); where it passes through none, the owner is asked about the cost itself, below.
  const solBuy = buy && want.from.major === "SOL";
  const solPrice = plan.quote?.sol_for_usdc;
  const venueAllowance = matched > 0n && (solBuy || pair || solPrice) ? matched : 0n;
  const solOut = -deltas.sol.delta;
  const solBeyond = solBuy ? solOut - want.amountIn : solOut; // the SOL that is swapped is no cost
  const venueCost = venueAllowance > 0n && solBeyond > overheadAll ? min(solBeyond - overheadAll, venueAllowance) : 0n;

  // Input leaves, output arrives: each by the asset's own kind of account, and only the amount swapped (plus fees and rent for SOL).
  let grossOut;
  if (want.from.major === "USDC") {
    const out = -deltas.usdc.delta;
    if (out > want.amountIn) rule.push(refuse("solana_swap.sim_input_outflow", `the swap would take ${out} USDC units, more than the ${want.amountIn} being swapped`));
    if (deltas.created_usdc_rent > 0n) rule.push(refuse("solana_swap.sim_input_outflow", "a USDC swap should not create a USDC account"));
  } else if (want.from.major === "SOL") {
    const allowed = overheadAll + venueAllowance;
    if (solOut > want.amountIn + allowed) rule.push(refuse("solana_swap.sim_input_outflow", `the swap would take ${solOut} lamports, more than the ${want.amountIn} swapped plus ${allowed} of fees and rent${buy ? `.${costsBuy}` : ""}`));
  } else {
    const out = -movedIn.delta;
    if (out > want.amountIn) rule.push(refuse("solana_swap.sim_input_outflow", `the swap would take ${out} base units of the token, more than the ${want.amountIn} being swapped`));
    if (movedIn.created_rent > 0n) rule.push(refuse("solana_swap.sim_input_outflow", "the sale of a token should not create another account for it"));
  }
  if (want.to.major === "USDC") grossOut = deltas.usdc.delta;
  else if (want.to.major === "SOL") grossOut = deltas.sol.delta + simFee; // SOL received, before the network fee
  else grossOut = deltas.tail.delta; // the token as it lands (after any transfer fee the mint charges)
  // Whatever the asset swapped, SOL does not leave beyond the network fee and the rent of the accounts the swap creates.
  if (want.from.major !== "SOL" && want.to.major !== "SOL" && solOut > overheadAll + venueAllowance) {
    const unpriced = ` In plain words: opening a new account for this trade costs ${formatUnits(matched, 9)} SOL, once, and this quote holds no SOL price to weigh that against what the ${buy ? "buy spends" : "sale returns"}, so the kit stops.`;
    const why = !solPrice && matched > 0n && solOut <= overheadAll + matched ? unpriced : buy || pair ? costsBuy : costsSol;
    rule.push(refuse("solana_swap.sim_input_outflow", `the swap would take ${solOut} lamports of SOL, more than the ${overheadAll + venueAllowance} of fees and rent.${why}`));
  }
  // Said to the owner wherever the swap is shown, and held against what the sale returns or the buy spends. With USDC that comparison
  // is only as good as the SOL price in Jupiter's quote (`solForUsdc`); the caps above hold without it. `cost` is all the sentence
  // names, so it is also the figure a later check of this swap is held to. The rent of the wallet's own accounts alone is not said
  // here and counts as no cost.
  let oneTimeCost = null;
  const findings = []; // what the owner is told, and is no reason to refuse (./warnings.js)
  let minReceived = minOut; // the least that reaches the wallet: the transaction's minimum, less a transfer fee the mint declares
  const cost = venueCost > 0n ? venueCost + ownRent : 0n;
  if (shownCost !== undefined && cost > BigInt(shownCost)) {
    const was = BigInt(shownCost) > 0n ? `more than the ${formatUnits(shownCost, 9)} SOL you were shown` : "and you were shown no such cost";
    rule.push(refuse("price_changed", `opening an account for this trade now costs ${formatUnits(cost, 9)} SOL, once, ${was}; nothing was signed. To see the new cost before anything is signed, use --dry-run or a new preview`));
  }
  if (cost > 0n) {
    const part = (lamports, what) => (lamports > 0n ? [`${formatUnits(lamports, 9)} SOL to open ${what}`] : []);
    const parts = [...part(venueCost, `an account this ${buy ? "buy" : pair ? "swap" : "trade"} needs`), ...part(tailRent, "your account for the token"), ...part(deltas.created_usdc_rent, "your USDC account")];
    const all = `${parts.join(", and ")}${parts.length > 1 ? ` (${formatUnits(cost, 9)} SOL together)` : ""}`;
    // In the units it is weighed in: lamports in a buy with SOL or a swap of two tokens, USDC units otherwise.
    const inSol = solBuy || pair;
    const worth = inSol ? cost : (cost * big(solPrice.usdc_units) + big(solPrice.lamports) - 1n) / big(solPrice.lamports);
    oneTimeCost = `One-time cost: ${all}. It leaves your wallet in SOL, on top of ${buy || pair ? "the amount you swap and " : ""}the network fee${inSol ? "" : `, and is worth about ${formatUnits(worth, 6)} USDC at this quote's SOL price`}.`;
    // A cost larger than the trade is a bad deal, not a wrong transaction: said, and the owner chooses. What it can take is capped above.
    if (pair) {
      const through = plan.quote.sol_through_lamports;
      if (!through) findings.push(finding("one_time_cost_not_compared", "caution", `This swap takes ${all}, once. The quote does not show what the swap is worth in SOL, so the kit cannot say how large that is beside it.`));
      else if (worth > big(through)) findings.push(finding("one_time_cost_above_trade", "high", `This swap costs more, once, than it is worth: it takes ${all}, once, and swaps tokens worth about ${formatUnits(through, 9)} SOL.`));
    } else if (buy) {
      if (worth > want.amountIn) findings.push(finding("one_time_cost_above_trade", "high", `This buy costs more, once, than it spends on the token: it takes ${all}, once${solBuy ? "" : `, worth about ${formatUnits(worth, 6)} USDC`}, and spends ${formatUnits(want.amountIn, want.from.decimals)} ${want.from.label}.`));
    } else if (worth > grossOut) findings.push(finding("one_time_cost_above_trade", "high", `This sale costs more than it returns: it takes ${all}, once, worth about ${formatUnits(worth, 6)} USDC, and returns ${formatUnits(grossOut > 0n ? grossOut : 0n, 6)} USDC.`));
  }
  // Jupiter's quote and the minimum it enforces are before the token's own transfer fee, which the mint takes on the way to the wallet.
  // A token bought may land under the minimum by that fee and no more: the fee is the one the mint declares, read from the chain above.
  const taxBps = tail && !want.to.major ? tail.info.transfer_fee?.bps ?? 0 : 0;
  const leastReceived = (minOut * BigInt(10_000 - taxBps)) / 10_000n;
  if (grossOut < minOut && taxBps > 0 && leastReceived > 0n && grossOut >= leastReceived) {
    minReceived = leastReceived;
    findings.push(finding(`transfer_tax_upto_${Math.ceil(taxBps / 100)}pct`, severityOf(taxBps / 100), `This token takes ${taxBps / 100}% of every transfer. The simulation delivers ${formatUnits(grossOut, want.to.decimals)} ${want.to.label}, and you receive at least ${formatUnits(leastReceived, want.to.decimals)}: the minimum of ${formatUnits(minOut, want.to.decimals)} less that fee.`));
  } else if (grossOut < minOut) {
    const why = venueRent > 0n && grossOut + venueRent >= minOut ? costsOnce : sale && want.to.major === "SOL" && deltas.sol.delta < 0n ? costsMore : "";
    rule.push(refuse("solana_swap.sim_output_inflow", `the simulation delivers ${grossOut} ${want.to.label} base units, below the minimum of ${minOut}${why && `.${why}`}`));
  }
  for (const o of deltas.others) if (o.delta < 0n) rule.push(refuse("solana_swap.sim_other_asset", `the swap would reduce the agent's balance of ${o.mint} by ${-o.delta}`));
  // USDC is an asset like any other when it is no side of the swap (between SOL and a token): `others` leaves it out.
  if (want.from.major !== "USDC" && want.to.major !== "USDC" && deltas.usdc.delta < 0n) {
    rule.push(refuse("solana_swap.sim_other_asset", `the swap would reduce the agent's balance of USDC by ${-deltas.usdc.delta} base units`));
  }
  // No swap closes a token account of the agent's, gives it away or takes SOL out of it: that SOL is in no balance above.
  for (const a of deltas.given_up) {
    rule.push(refuse("solana_swap.sim_other_asset", a.kept ? `the swap would take ${a.lamports} lamports of SOL out of the agent's account for ${a.mint}` : `after the swap the agent would no longer have its account for ${a.mint}, which holds ${a.lamports} lamports of SOL`));
  }
  // An account for a token that is no part of the swap, paid for with the agent's SOL. When SOL is swapped for USDC, the SOL
  // check above refuses it; when SOL comes out, a good price would hide it, and in any other swap with a long-tail token the allowance above would pay for it.
  if (want.to.major === "SOL" || usdcSale || buy || pair) {
    for (const a of deltas.left_behind) rule.push(refuse("solana_swap.sim_input_outflow", `the swap would leave behind a new account for ${a.mint}, which costs ${a.lamports} lamports of SOL`));
  }

  // The fee in the fee account: an input fee is within a share of the amount swapped; an output fee is within a share
  // of what the pool paid out (what reached the agent, the fee itself, and the SOL it paid for new accounts, `venueRent`: without
  // that a wallet's first sale in such a pool is refused for an honest fee). A build that puts more into a new account to hide a
  // larger fee gains nothing, since the same SOL is then missing from what reached the agent; new accounts paid for by someone
  // else could raise the cap, by the fee's share of MAX_VENUE_RENT_LAMPORTS at most (about 0.00002 SOL at 1%).
  // `route_v2` does not name the fee account (it is the first account after the named ones), so there the fee must also arrive:
  // one that went nowhere would mean that this kit reads that instruction wrongly. One base unit is left for rounding.
  let feeObserved = null;
  let maxFee = feeLeg === "input" ? maxFeeInput : null;
  if (feeAccount) {
    const ch = tokenAccountChange(view, feeAccount);
    if (!ch || !ch.existed || ch.mint !== feeSide.mint) {
      rule.push(refuse("solana_swap.fee_account", `the fee account ${feeAccount} is not an initialised ${feeSide.symbol} token account in the simulation`));
    } else {
      feeObserved = ch.post - ch.pre;
      if (feeLeg === "output") maxFee = ((grossOut + venueRent + feeObserved) * BigInt(feeBps) + 9_999n) / 10_000n + 1n;
      if (feeObserved < 0n || feeObserved > maxFee) rule.push(refuse("solana_swap.fee_account", `the simulated fee is ${feeObserved} ${feeSide.symbol} base units, outside the disclosed 0 to ${maxFee}`));
      else if (plan.build === "plain_v2" && feeObserved < (want.amountIn * BigInt(feeBps)) / 10_000n - 1n) rule.push(refuse("solana_swap.fee_account", `the simulated fee is ${feeObserved} ${feeSide.symbol} base units, less than the ${feeBps} basis points the preview shows`));
    }
  }
  if (rule.length) throw new Refused(rule);

  return {
    ok: true,
    programs: facts.programs.map((p) => ({ id: p, name: SWAP_PROGRAM_ALLOWLIST[p] })),
    lookup_tables: Object.keys(altTables).length,
    instruction_count: facts.instruction_count,
    priority_lamports: Number(facts.priority_lamports),
    // Read out of Jupiter's instruction data, not out of the plan.
    jupiter: {
      instruction: facts.route.instruction,
      route_steps: facts.route.steps,
      in_amount: facts.route.inAmount.toString(),
      quoted_out: facts.route.quotedOut.toString(),
      slippage_bps: facts.route.slippageBps,
      platform_fee_bps: facts.route.platformFeeBps,
      enforced_min_out: minOutFor(facts.route.quotedOut, facts.route.slippageBps).toString(),
    },
    simulated: {
      network_fee_lamports: simFee.toString(),
      input_outflow: (want.from.major === "USDC" ? -deltas.usdc.delta : want.from.major === "SOL" ? -deltas.sol.delta : -movedIn.delta).toString(),
      output_inflow: grossOut.toString(),
      min_out: minOut.toString(),
      created_usdc_rent_lamports: deltas.created_usdc_rent.toString(),
      created_token_rent_lamports: tail ? deltas.created_tail_rent.toString() : null,
      // Only in a sale for USDC, a buy or a swap of two tokens that pays it: SOL out of the wallet for a new account that is not its own.
      // `one_time_cost_lamports` is the total the sentence names.
      ...(oneTimeCost ? { venue_account_lamports: venueCost.toString(), one_time_cost_lamports: cost.toString() } : {}),
      fee_observed_units: feeObserved === null ? null : feeObserved.toString(),
      // An input fee: the most the amount swapped allows. An output fee: the most the simulated payout allows.
      fee_disclosed_max_units: feeAccount ? maxFee.toString() : null,
      fee_leg: feeAccount ? feeLeg : null,
    },
    ...(oneTimeCost ? { one_time_cost: oneTimeCost } : {}),
    // Only when the token's own transfer fee takes the least the wallet receives below the transaction's minimum.
    ...(minReceived < minOut ? { min_received: minReceived.toString() } : {}),
    ...(findings.length ? { findings } : {}),
    token: tail ? { mint: tail.mint, program: tail.program, program_name: tail.info.program_name, decimals: tail.decimals, extensions: tail.info.extensions, transfer_fee_bps: tail.info.transfer_fee?.bps ?? null, freeze_authority: tail.info.freeze_authority, mint_authority: tail.info.mint_authority } : null,
  };
}

// ---------------------------------------------------------------- execute

async function assertPlanFresh(plan, r, d) {
  const age = d.now() - plan.built_at;
  if (!(age >= 0) || age > PLAN_MAX_AGE_MS) throw new PlanStale(`the swap was built ${Math.round(age / 1000)} s ago and its blockhash is about to expire; rebuild it (nothing was signed)`);
  // Ask the chain about the blockhash that is in the bytes about to be signed. Jupiter's
  // `lastValidBlockHeight` is not consulted: it is a claim next to the transaction, not
  // part of it.
  let blockhash;
  try {
    blockhash = getCompiledTransactionMessageDecoder().decode(decodeTxBase64(plan.swap_transaction).messageBytes).lifetimeToken;
  } catch (err) {
    throw coded("solana_swap.tx_unreadable", `the swap transaction could not be read to check its blockhash (${String(err.message).slice(0, 120)}); nothing was signed`);
  }
  const { value: valid } = await readSolanaRpc(
    () => r.isBlockhashValid(blockhash, { commitment: "confirmed" }).send(),
    (why) => `could not check that the swap's blockhash is still valid (${why}); nothing was signed`,
    d,
  );
  if (valid !== true) throw new PlanStale("the swap's blockhash is no longer valid; rebuild it (nothing was signed)");
}

/** Where the agent ended up, from a confirmed transaction. Null when the chain read fails (never zero). */
async function actualOutput(sig, plan, r) {
  try {
    const t = await withTimeout(r.getTransaction(sig, { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" }).send());
    if (!t?.meta) return null;
    const loaded = t.meta.loadedAddresses ?? { writable: [], readonly: [] };
    const keys = [...t.transaction.message.accountKeys, ...(loaded.writable ?? []), ...(loaded.readonly ?? [])];
    const tailOut = plan.mint_out !== USDC_MINT && plan.mint_out !== WSOL_MINT ? plan.mint_out : null;
    const tailIn = plan.mint_in !== USDC_MINT && plan.mint_in !== WSOL_MINT ? plan.mint_in : null;
    const deltas = balanceDeltas({ keys, preBalances: t.meta.preBalances, postBalances: t.meta.postBalances, preTokenBalances: t.meta.preTokenBalances, postTokenBalances: t.meta.postTokenBalances }, plan.agent, tailOut ?? tailIn);
    if (tailOut) return deltas.tail.delta; // the token as it landed (after any transfer fee the mint charges)
    return plan.mint_out === USDC_MINT ? deltas.usdc.delta : deltas.sol.delta + big(t.meta.fee) + deltas.created_usdc_rent;
  } catch {
    return null;
  }
}

/**
 * Sign and send a verified plan, under the owner's limits. Same order as
 * `sendUsdc`: verify, reserve, sign, record the signature, broadcast, poll.
 *
 *   Refused     the limits (or the verification) said no; nothing signed
 *   PlanStale   the blockhash is too old; rebuild the plan; nothing reserved
 *   Pending     it may still land (a preflight refusal included): stays counted, do NOT retry
 *   Error       it failed onchain and that is final (released), or something failed before signing (released)
 *
 * deps: rpc, signer (default: the wallet's Solana key), policy (default: policy.json),
 * intent (default: the plan's own; also takes slippage_bps, fee_bps and max_one_time_cost_lamports to
 * hold the transaction to what the owner asked for, Sato Hub disclosed and the owner was shown), usdNotional
 * (REQUIRED: the oracle-sized USD value the limits are checked against; the plan's own
 * estimate is never used in its place) or `unpriced: true` when that value is not known (the row then says so, with
 * no dollar figure), warnings (what the owner was told, for the ledger row) or checkFindings (the same, given what this check found), now, sleep, pollMs, maxPolls.
 */
export async function executeSolanaSwap(plan, deps = {}) {
  const d = withDefaults(deps);
  const r = d.rpc ?? defaultRpc();
  const unpriced = d.unpriced === true; // said by the caller, never read from a missing figure
  const usd = unpriced ? null : d.usdNotional;
  if (!unpriced && (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0)) {
    throw coded("solana_swap.no_usd_size", "usdNotional is required: the USD size of this swap, measured independently of the quote, so the owner's limits can be checked; nothing was signed");
  }

  await assertPlanFresh(plan, r, d);
  const verification = await verifySolanaSwapPlan(plan, d.intent, d);
  // This check may find what the first one did not (the token's fee now takes the amount under the minimum). The caller says whether
  // the owner has to see it first (it throws, and nothing is reserved), and returns every warning for the ledger row.
  const warnings = d.checkFindings ? d.checkFindings(verification.findings ?? []) : d.warnings;

  const entry = await reserve(d.policy ?? loadPolicy(), {
    kind: "swap",
    chain: "solana",
    usd,
    to: "jupiter",
    asset_in: plan.from,
    asset_out: plan.to,
    amount_in: plan.amount_in,
    min_out: plan.quote.min_out,
    slippage_bps: plan.quote.slippage_bps, // held to the owner's cap again, under the lock
    sato_fee_bps: plan.fee?.bps, // beside usd, as on EVM: a rule's caps count it
    ...(unpriced ? { unpriced: true } : {}),
    ...(warnings?.length ? { warnings } : {}),
  });

  let signed;
  try {
    // The clock may have run while verifying and reserving: look again right before signing.
    await assertPlanFresh(plan, r, d);
    const adapter = await solanaAdapter({ given: d.adapter, signer: d.signer });
    if ((await adapter.address()) !== plan.agent) throw coded("solana_swap.wrong_signer", "the signing key is not the agent the plan was built for");
    const expires_by_height = await expiryCeiling(r); // our own bound, for `reconcile`; Jupiter's height is a claim
    assertJobMinimum(entry, plan.quote.min_out);
    const side = (mint) => (mint === WSOL_MINT ? "SOL" : mint);
    const expect = { chain: "solana", asset: side(plan.mint_in), amountUnits: plan.amount_in, outputAsset: side(plan.mint_out) }; // verified above against the intent
    // The adapter looks for the owner's stop right before it signs.
    const tx = await signSolanaTx(adapter, decodeTxBase64(plan.swap_transaction), { purpose: "solana_swap", requestId: requestIdFor(entry), expect });
    signed = { wire: getBase64EncodedWireTransaction(tx), signature: getSignatureFromTransaction(tx), expires_by_height };
  } catch (err) {
    if (holdOpen(entry, err)) throw err;
    release(entry, "failed before signing; nothing sent", { error: String(err.message) });
    throw err;
  }

  const sent = await broadcastAndConfirm(entry, signed, r, {
    sleep: d.sleep,
    ...(d.pollMs !== undefined ? { pollMs: d.pollMs } : {}),
    ...(d.maxPolls !== undefined ? { maxPolls: d.maxPolls } : {}),
    onConfirmed: async (signature) => ({ amount_out: (await actualOutput(signature, plan, r))?.toString() ?? null }),
  });
  return {
    tx: sent.tx,
    explorer: sent.explorer,
    usd,
    asset_in: plan.from,
    asset_out: plan.to,
    amount_in: plan.amount_in,
    amount_out: sent.amount_out,
    min_out: plan.quote.min_out,
    fee: plan.fee,
    verification,
  };
}

// ---------------------------------------------------------------- dry run

/**
 * Plan and verify; reserve nothing, sign nothing, send nothing. Calls Jupiter's
 * public quote/build API and the RPC's simulation, both read-only. The returned
 * plan omits the transaction bytes unless `deps.includeTransaction` is set.
 */
export async function dryRunSolanaSwap(params, deps = {}) {
  const d = withDefaults(deps);
  const plan = await planSolanaSwap(params, d);
  const verification = await verifySolanaSwapPlan(plan, { agent: plan.agent, from: plan.from, to: plan.to, amount_in: plan.amount_in, fee_bps: d.satoFeeBps, fee_tier: d.satoFeeTier }, d);
  const { swap_transaction: tx, ...rest } = plan;
  return { dry_run: true, chain: "solana", plan: d.includeTransaction ? plan : rest, verification, simulated: true, usd: plan.usd_estimate };
}
