// One swap, end to end, on either chain: the order every check runs in, so the
// CLI stays small and the two chains cannot drift apart.
//
//   1. the owner's choices: chain, swaps turned on, slippage cap, trades per 24h
//   2. what is being traded, read FROM THE CHAIN: USDC, ETH, WETH, SOL, or any other
//      token by its Base address or Solana mint (decimals and token program come from
//      the chain, never from Sato Hub's resolver or from a link). Any two different assets are a pair.
//   3. an INDEPENDENT price (Chainlink on Base, for ETH and for SOL). With none, the trade is
//      flagged and no dollar figure is made up for it: a stablecoin side is still its own value.
//      The USD figure held to the limits is the major leg:
//        USDC sold      the amount
//        ETH / SOL sold the amount x the Chainlink price
//        a token sold   unknown until the quote (there is no independent token price);
//                       sized from the major leg it returns (USDC, or ETH / SOL x the
//                       Chainlink price) and the limits are checked AGAIN before any
//                       approval of the quote or any signing
//        token for token  not known: said, and counted against no limit in dollars
//   4. the quote and the unsigned transaction (Sato Hub on Base; Jupiter on
//      Solana with Sato's signed fee disclosure), then the chain module's own
//      verification and simulation (pinned contracts/programs, balance deltas)
//   5. USDC <-> ETH and USDC <-> SOL: the quote's implied price is held against the oracle
//      price, and one beyond the feed's tolerance (src/chains.js) is flagged. A token pair has no independent
//      price, so this check does not apply; the market figures are shown instead. Two volatile majors are held to both prices.
//   6. slippage: the owner's flag, else the owner's cap, else a default picked for the
//      trade (50 bps between majors, 150 bps with a token, plus each Solana token's own
//      transfer fee). The kit has no ceiling of its own; a high one is flagged
//   7. a trade that looks like a bad deal is FLAGGED, never refused (CONFIRM below, ./warnings.js): high
//      slippage, a large price impact or value gap, a price off the market, a poor or failed sell-back test,
//      a token whose issuer holds a power over it, a value that cannot be counted against the owner's limits.
//      With the owner's `trade_warnings` on "ask" (the default) it stops for their approval of exactly that
//      trade; on "auto" it goes ahead, with the same warnings shown and recorded
//   8. execute under the ledger/lock/exit-code contract (in the chain modules)
//
// Steps 1-7 run for a dry run too; a dry run stops there.

import { address as solAddress } from "@solana/kit";
import { erc20Abi } from "viem";
import { evaluate, loadPolicy, tradeWarningsAsk } from "../policy.js";
import { spentLast24h } from "../ledger.js";
import { NeedsApproval, Refused } from "../errors.js";
import { consumeApproval, requestApproval } from "../approvals.js";
import { oraclePrice, oracleTolerancePct, quoteWithinOracle, PriceUnavailable } from "../price.js";
import { DEFAULT_EVM_CHAIN, chainKeys, chainsWith, evmChain, evmChainKeys, getChain, isEvm, isKnownChain, isStableSymbol, labelOf, oracleChainOf, orList, priceName, wrappedBtcByName, wrappedBtcsOf } from "../chains.js";
import { reasonFor } from "../coverage/chains.js";
import { gasLine } from "../gas.js";
import { callTool, gateTargetsText, gateView, looksLikeLink, resolveTokenViaHub, runCheck, swapGateRefusals } from "../satohub.js";
import { verifyHubSignature } from "../hub-signature.js";
import { addressFor, addresses } from "../wallet.js";
import { usdcUnits, roundUsd } from "../amount.js";
import { nameShortfall, shortfall } from "../enough.js";
import { clean, cleanBody, kitUpdateLine, satoPausedMessage } from "../text.js";
import { noteKitUpdate, verifiedKitUpdate } from "../kit-update.js";
import { reader as baseReader } from "../base.js";
import * as evm from "./evm.js";
import { isPractice } from "../store.js";
import { preparePracticeSwap } from "../practice/swap.js";
import * as sol from "./solana.js";
import { rpc as solanaRpc } from "../solana.js";
import { FEE_TIERS, approvalFeeCeiling, approvalFeeLine, feePercent, feeText, flaggedFeeBps, pairTier } from "./fee-tier.js";
import { referralFeeSentence, referralView, referrerFor, referrerRefusalMessage } from "./referral.js";
import { assertMinOut } from "../automation/bound.js";
import { STOP_ASKING_LINE, finding, mergeFindings, severityOf, stoppingFindings, uncountedFindings, warningLines, warningsOf } from "./warnings.js";

const refuse = (rule, message, limit = null, observed = null) => new Refused([{ rule, limit, observed, message }]);
/** A refusal that quotes Sato Hub's own reason: said whole, where `Refused` keeps the first 500 characters of a message (the parts are cleaned already). */
const refuseWhole = (rule, message) => Object.assign(refuse(rule, message), { message: `REFUSED ${rule}: ${message}` });
/** A stop that is not a refusal, with the rule id the outcome note reports it by. */
const coded = (code, message) => Object.assign(new Error(message), { code });
const RULE_ID = /^[a-z0-9_.-]{1,64}$/;
/** An error from anywhere on the Solana path, given a rule id when it carries none of ours (a Node code such as ECONNRESET is not one). */
function withId(err) {
  if (err instanceof Refused || err instanceof NeedsApproval || !(err instanceof Error) || RULE_ID.test(err.code ?? "")) return err;
  Object.defineProperty(err, "code", { value: "solana_swap.failed", configurable: true, writable: true, enumerable: true });
  return err;
}
/** The kit's own fee tier for a sized swap: from which side is a major (its symbol) and which a long-tail token. */
const tierOfSized = (sized) => pairTier(sized.fromAsset.kind === "major" ? sized.from : null, sized.toAsset.kind === "major" ? sized.to : null);
const DISCLOSURE_MAX_AGE_MS = 120_000;

/** From where a figure is flagged to the owner (how severe it is: ./warnings.js). Whole basis points, except the Base value gap (percent). */
export const CONFIRM = Object.freeze({ slippageBps: 300, priceImpactBps: 300, valueGapPct: 3, sellBackLossBps: 300, hubQuoteGapBps: 300 });
// hubQuoteGapBps (EVM token SALES): how much worse than KyberSwap's own public quote for the same sale (read by the kit, before
// Sato Hub is asked) Sato Hub's signed amount_out may be, with Sato's disclosed fee added back, before the trade is flagged.
/** The largest figure a slippage can be: under 100%, since at 100% there is no minimum at all. How much is too much is the owner's to say. */
export const MAX_SLIPPAGE_BPS = 9_999;
/** The slippage picked per trade when neither the owner's flag nor the owner's cap says: between majors, and with a token. */
export const DEFAULT_SLIPPAGE_BPS = Object.freeze({ majors: 50, token: 150 });

// The major assets of each chain, by symbol: its decimals, and the oracle asset that prices it (the volatile ones). An EVM
// chain's are its registry entry's: every stable (no oracle), then the native coin and the wrapped native (both priced as the native),
// then the chain's pinned wrapped BTC (priced as BTC; a major for sizing, the limits and the fee tier, never a fee asset).
const btcMajor = (key) => Object.fromEntries(wrappedBtcsOf(key).map((w) => [w.symbol, { decimals: w.decimals, oracle: w.oracle, wrappedBtc: true }]));
const evmMajors = (key) => {
  const c = evmChain(key);
  return {
    ...Object.fromEntries(Object.values(c.stables).map((s) => [s.symbol, { decimals: s.decimals }])),
    [c.native.symbol]: { decimals: c.native.decimals, oracle: c.native.oracle },
    [c.wrappedNative.symbol]: { decimals: c.wrappedNative.decimals, oracle: c.native.oracle },
    ...btcMajor(key),
  };
};
const MAJORS = {
  ...Object.fromEntries(evmChainKeys().map((k) => [k, evmMajors(k)])),
  solana: { USDC: { decimals: 6 }, SOL: { decimals: 9, oracle: "SOL" }, ...btcMajor("solana") },
};
/** Every major but the wrapped BTC. */
const tokenMajors = (chain) => Object.keys(MAJORS[chain]).filter((s) => !MAJORS[chain][s].wrappedBtc);
/**
 * Is this resolved asset one of the chain's stablecoins, by the symbol it is shown under? Its amount is its USD value. A
 * long-tail token is always shown with its short address beside its symbol, so it can never pass for one.
 */
const isStableAsset = (chain, asset) => isStableSymbol(chain, asset.symbol);
/**
 * The assets named in "--amount all ... give an amount". On Base and Solana this is the line v0.3 printed ("USDC, ETH, WETH or SOL"),
 * kept as it was; every other chain names its own.
 */
const amountAllAssets = (chain) => orList(chain === DEFAULT_EVM_CHAIN || chain === "solana" ? ["USDC", "ETH", "WETH", "SOL"] : tokenMajors(chain));
/** The options an oracle read takes on this chain: an EVM chain reads its own feeds; Solana's SOL/USD is read where Chainlink publishes it. */
const oracleOpts = (chain) => (isEvm(chain) ? { chain } : {});
/** Symbols a token must not be shown under without its address: a scam token can call itself USDC. */
/** A long-tail token is always shown with its short address ("PEPE 0x6982…1933", "DezX…B263"): its symbol is whatever its creator wrote. */
export const shortBaseAddress = (a) => `${String(a).slice(0, 6)}…${String(a).slice(-4)}`;
export const shortMint = (a) => `${String(a).slice(0, 4)}…${String(a).slice(-4)}`;
const isEvmAddress = (s) => /^0x[0-9a-fA-F]{40}$/.test(s);
/** What an EVM chain module is given besides the caller's own deps: the chain the call is about. */
const evmDeps = (deps, chain) => ({ ...(deps.baseDeps ?? {}), chain });
const isSolanaMint = (s) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);

const withTimeout = (p, ms = 20_000) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`RPC timed out after ${ms} ms`)), ms);
    Promise.resolve(p).then(
      (v) => (clearTimeout(timer), resolve(v)),
      (e) => (clearTimeout(timer), reject(e)),
    );
  });

/** A plain positive decimal with at most `decimals` places, as base units. Never rounded. */
function toUnits(amount, decimals, label) {
  const s = String(amount);
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m || (m[2] ?? "").length > decimals || !(Number(s) > 0)) throw coded("swap.bad_amount", `not a ${label} amount: "${amount}" (a plain positive number with at most ${decimals} decimals)`);
  return BigInt(m[1]) * 10n ** BigInt(decimals) + BigInt((m[2] ?? "").padEnd(decimals, "0") || "0");
}
const unitsToText = (units, decimals) => sol.formatUnits(units, decimals);

// ---------------------------------------------------------------- what is being traded

/**
 * A link is turned into a token by Sato Hub's resolver and nothing else (the kit never parses one itself).
 * An address or mint passes through. Returns { input, hub } where `hub` is Sato Hub's answer for a link.
 */
async function inputToAddress(chain, raw, deps) {
  const input = String(raw ?? "").trim();
  if (!looksLikeLink(input)) return { input, hub: null };
  // The same signature check as Sato Hub's fee disclosure (two minutes old at most). A link decides WHICH token is traded, so an
  // answer that cannot be shown to come from Sato Hub is not followed; the owner sends the contract address instead.
  const res = await (deps.resolveHub ?? resolveTokenViaHub)(input, { chain, verifySignature: deps.verifySignature, maxAgeMs: DISCLOSURE_MAX_AGE_MS });
  if (res.ok && res.signature?.ok !== true) {
    throw refuse("resolver_unsigned", `Sato Hub's answer for this link could not be shown to be signed by Sato Hub (${clean(res.signature?.error ?? "no signature", 160)}); send the contract address instead`);
  }
  if (!res.ok) {
    // Coded, as below: the outcome note says why, the text stays local.
    throw Object.assign(new Error(
      res.reason === "not_resolved"
        ? `Sato Hub could not resolve this link (${clean(res.error, 200)}); send the contract address instead`
        : "Sato Hub could not resolve this link right now; send the contract address instead",
    ), { code: res.reason === "not_resolved" ? "swap.link_not_resolved" : "swap.link_unavailable" });
  }
  if (res.token.chain !== chain) throw coded("swap.link_other_chain", `that link is for ${res.token.chain}, but --chain is ${chain}`);
  return { input: res.token.address, hub: res.token };
}

/**
 * One side of a swap, read from the chain. Returns
 *   { kind: "major" | "token", symbol (the label shown), id (address or mint), decimals, oracle, arg (what the chain module is
 *     given), info (the module's own resolution), hub (Sato Hub's hint for a link, or null), disagreements }
 */
async function resolveAsset(chain, raw, deps, label) {
  const { input, hub } = await inputToAddress(chain, raw, deps);
  // Coded so the outcome note says why (a ticker such as BONK or $WIF is the usual cause); the text stays local.
  const generic = () =>
    Object.assign(new Error(
      isEvm(chain)
        ? `${label}: on ${chain} the kit swaps ${Object.keys(MAJORS[chain]).join(", ")}, or a token by its 0x contract address (or a link); "${clean(raw, 60)}" is none of those`
        : `${label}: on solana the kit swaps ${Object.keys(MAJORS.solana).join(", ")}, or a token by its mint address (or a link); "${clean(raw, 60)}" is none of those. A ticker or name is not enough (many tokens share one): pass the token's mint address, the "CA" on DexScreener or Birdeye, the "Token" address on Solscan, or the address that usually ends in "pump" on pump.fun`,
    ), { code: "swap.asset_not_recognized" });
  let asset;
  try {
    if (isEvm(chain)) {
      const t = await (deps.resolveBaseToken ?? evm.resolveBaseToken)(input, evmDeps(deps, chain));
      const short = shortBaseAddress(t.address);
      const shown = t.major ? t.symbol : t.symbol === short ? short : `${t.symbol} ${short}`;
      // The pinned wrapped BTC is a major priced as BTC (src/swap/evm.js reads its decimals from the chain and holds them to the pin).
      const oracle = t.major ? (t.wrappedBtc ? "BTC" : MAJORS[chain][t.symbol]?.oracle) : undefined;
      asset = { kind: t.major ? "major" : "token", symbol: shown, id: t.address, decimals: t.decimals, oracle, wrappedBtc: Boolean(t.wrappedBtc), arg: t, name: t.name ?? null, info: t };
    } else {
      const t = await (deps.resolveSolanaToken ?? sol.resolveSolanaToken)(input, deps.solDeps ?? {});
      (deps.assertSolanaTokenTradable ?? sol.assertSolanaTokenTradable)(t);
      if (t.wrapped_btc) {
        // cbBTC: read from the chain by the Solana module (program and decimals held to the pin), traded by its mint, priced as BTC.
        asset = { kind: "major", symbol: t.wrapped_btc, id: t.mint, decimals: t.decimals, oracle: "BTC", wrappedBtc: true, arg: t.mint, name: null, info: t };
      } else {
        asset = { kind: t.major ? "major" : "token", symbol: t.major ?? shortMint(t.mint), id: t.mint, decimals: t.decimals, oracle: t.major ? MAJORS.solana[t.major]?.oracle : undefined, arg: t.major ?? t.mint, name: null, info: t };
      }
    }
  } catch (err) {
    if (err instanceof Refused) throw err;
    const looksRight = isEvm(chain) ? isEvmAddress(input) : isSolanaMint(input);
    const namedMajor = Object.keys(MAJORS[chain]).some((s) => s.toUpperCase() === input.toUpperCase()) || wrappedBtcByName(chain, input) !== null;
    if (!looksRight && !namedMajor) throw generic();
    throw coded(typeof err?.code === "string" ? err.code : "swap.asset_unreadable", `${label}: ${err.message}`);
  }
  asset.hub = hub;
  asset.disagreements = hub ? compareHubWithChain(chain, hub, asset.info) : [];
  return asset;
}

/**
 * Where Sato Hub's resolver and the chain disagree, in plain words. The chain wins: the swap and the card use the
 * chain's decimals, program and authorities. Sato Hub's name, price and liquidity are only ever shown, never relied on.
 */
export function compareHubWithChain(chain, hub, info) {
  const out = [];
  if (!hub || !info) return out;
  if (Number.isInteger(hub.decimals) && Number.isInteger(info.decimals) && hub.decimals !== info.decimals) {
    out.push(`Sato Hub says ${hub.decimals} decimals; the chain says ${info.decimals}. The chain's value is used.`);
  }
  if (chain === "solana") {
    const names = { spl: "Token", "token-2022": "Token-2022" };
    if (hub.program && names[hub.program] && info.program_name && names[hub.program] !== info.program_name) {
      out.push(`Sato Hub says the ${names[hub.program]} program; the chain says ${info.program_name}. The chain's value is used.`);
    }
    for (const [field, label] of [["mint_authority", "mint authority"], ["freeze_authority", "freeze authority"]]) {
      if (hub[field] === undefined || hub[field] === null || typeof hub[field] !== "object") continue;
      const hubHolds = hub[field].set ? hub[field].address ?? "someone" : null;
      const chainHolds = info[field] ?? null;
      if ((hubHolds === null) !== (chainHolds === null) || (hubHolds && chainHolds && hubHolds !== "someone" && hubHolds !== chainHolds)) {
        out.push(`Sato Hub says the ${label} is ${hubHolds ? `set (${hubHolds})` : "revoked"}; the chain says ${chainHolds ? `set (${chainHolds})` : "revoked"}. The chain's value is used.`);
      }
    }
    if (Array.isArray(hub.token2022_extensions) && Array.isArray(info.extensions)) {
      const a = [...hub.token2022_extensions].sort().join(",");
      const b = [...info.extensions].sort().join(",");
      if (a !== b) out.push(`Sato Hub lists the Token-2022 extensions ${hub.token2022_extensions.length ? hub.token2022_extensions.join(", ") : "none"}; the chain lists ${info.extensions.length ? info.extensions.join(", ") : "none"}. The chain's list is used.`);
    }
  }
  return out;
}

/** The address whose funds a swap sells: the one the planners are given (src/swap/evm.js, src/swap/solana.js), else the wallet's. */
const sellerOf = (chain, deps) => (isEvm(chain) ? deps.baseDeps?.taker ?? deps.baseDeps?.c?.account?.address : deps.solDeps?.agent) ?? addressFor(chain);

/** The wallet's whole balance of a token, read from the chain (base units). */
async function defaultTokenBalance(chain, asset, deps) {
  const owner = sellerOf(chain, deps);
  if (isEvm(chain)) {
    const pub = (deps.baseDeps?.c ?? baseReader(chain)).pub;
    return BigInt(await withTimeout(pub.readContract({ address: asset.id, abi: erc20Abi, functionName: "balanceOf", args: [owner] })));
  }
  const r = deps.solDeps?.rpc ?? solanaRpc();
  const res = await sol.readSolanaRpc(() => r.getTokenAccountsByOwner(solAddress(owner), { mint: solAddress(asset.id) }, { encoding: "jsonParsed" }).send(), (why) => why, deps.solDeps ?? {});
  return res.value.reduce((s, x) => s + BigInt(x.account.data.parsed.info.tokenAmount.amount), 0n);
}

/** What src/enough.js needs to say that the wallet holds less than this swap sells. The read asks a busy or silent RPC once and never again. */
function sellOf({ chain, fromAsset, amount }, deps) {
  const evm = () => deps.baseDeps?.c ?? baseReader(chain, { retries: false });
  const native = isEvm(chain) ? fromAsset.arg?.native === true : fromAsset.arg === "SOL";
  const read = async () => {
    const once = isEvm(chain) ? { baseDeps: { ...deps.baseDeps, c: evm() } } : { solDeps: { ...deps.solDeps, rpcWait: { left: 0 } } };
    if (!native) return (deps.tokenBalance ?? defaultTokenBalance)(chain, fromAsset, { ...deps, ...once });
    const owner = sellerOf(chain, deps);
    if (isEvm(chain)) return evm().pub.getBalance({ address: owner });
    return (await (deps.solDeps?.rpc ?? solanaRpc()).getBalance(solAddress(owner), { commitment: "confirmed" }).send()).value;
  };
  return { read, units: toUnits(amount, fromAsset.decimals, fromAsset.symbol), decimals: fromAsset.decimals, symbol: fromAsset.symbol, chain, does: "this swap sells" };
}

// ---------------------------------------------------------------- slippage and the reasons to stop and ask

/** The slippage for this trade and why: the owner's flag, else the owner's cap, else a default picked for the trade (`tokenFeeBps`: what the tokens traded take on a transfer, together). */
export function chooseSlippage({ flag, cap, longTail, tokenFeeBps = 0 }) {
  const validate = (bps, what) => {
    if (!Number.isInteger(bps) || bps < 1 || bps > MAX_SLIPPAGE_BPS) throw coded("swap.bad_slippage", `${what} must be a whole number of basis points from 1 to ${MAX_SLIPPAGE_BPS} (got ${bps})`);
    return bps;
  };
  if (flag !== undefined && flag !== null) return { bps: validate(flag, "--slippage-bps"), source: "owner", default_bps: null };
  const base = longTail ? DEFAULT_SLIPPAGE_BPS.token + (Number.isInteger(tokenFeeBps) ? tokenFeeBps : 0) : DEFAULT_SLIPPAGE_BPS.majors;
  const def = Math.min(base, MAX_SLIPPAGE_BPS);
  // The owner's cap binds, and it is said when it is what set the figure (`owner_cap`, with the default it replaced: swapLines).
  if (Number.isInteger(cap) && cap < def) return { bps: cap, source: "owner_cap", default_bps: def };
  return { bps: def, source: "default", default_bps: def, ...(longTail && tokenFeeBps ? { includes_transfer_fee_bps: tokenFeeBps } : {}) };
}

/** The findings an approval is asked for, as the output and the approval name them: the code that is bound, and the words. */
const asReasons = (findings) => findings.map((f) => ({ code: f.approval_code, text: f.message }));

/**
 * A finding read from a quote carries the band the owner saw, rounded UP to the next whole
 * percent ("…_upto_5pct" for 4.2%). The code is what the approval binds, so a re-quote in
 * the same band still matches, and a worse one (or a different one) needs a new approval:
 * approving a 4% price impact never approves a 40% one.
 */
const band = (pct) => `upto_${Math.max(1, Math.ceil(Number(pct) - 1e-9))}pct`;

/** The long-tail tokens of a swap, the one sold first: none, one or two. */
const tailsOf = (sized) => [sized.fromAsset, sized.toAsset].filter((a) => a?.kind === "token");

/** What is known before any quote: the slippage (with its worst case in dollars, once `usd` is known), and a Solana token's issuer powers. */
function preConfirm(sized, usd = sized.usd) {
  const out = [];
  if (sized.slippageBps > CONFIRM.slippageBps) {
    const pct = sized.slippageBps / 100;
    const worst = usd > 0 ? `up to about $${roundUsd((usd * pct) / 100)} of a $${roundUsd(usd)} trade` : `up to ${pct}% of the trade`;
    out.push(finding("slippage_over_300_bps", severityOf(pct), `the slippage is ${sized.slippageBps} bps (${pct}%), above ${CONFIRM.slippageBps} bps: at worst this trade pays ${pct}% less than quoted, ${worst}`));
  }
  // A Solana token's powers over the agent's tokens (src/swap/solana.js `confirm`). An extension is `issuer_power_<name>`; the other
  // powers (a freeze authority, pausable transfers, a transfer fee above 300 bps) carry their own code, the fee in a band.
  // None of these depends on the slippage, so an owner's cap does not silence them.
  const tails = tailsOf(sized);
  for (const tail of tails) {
    // With two tokens each warning names its own.
    const who = tails.length > 1 ? tail.symbol : "the token";
    for (const c of tail.info?.confirm ?? []) out.push({ ...finding(c.code ?? `issuer_power_${c.extension}`, "caution", c.code ? `${who}: ${c.why}` : `${who} has the Token-2022 ${c.extension} extension: ${c.why}`), ...(tails.length > 1 ? { target: tail.id } : {}) });
  }
  return out;
}

/** EVM findings from a verified plan: the route's value gap (it includes pool fees, Sato's fee and gas), the sell-back test, and what the check itself found. */
function baseConfirm(plan, usd = null) {
  const out = [];
  const m = plan.market;
  // On a trade with a token, an answer with no market figure at all leaves nothing to judge the price by, so it is flagged.
  if (plan.long_tail && (!m || (typeof m.price_impact_pct !== "number" && typeof m.value_gap_pct !== "number"))) {
    out.push(finding("no_market_figure", "caution", "the quote gave no USD figures, so price impact can't be checked"));
  }
  if (m && typeof m.price_impact_pct === "number" && m.price_impact_pct > CONFIRM.priceImpactBps / 100) out.push(finding(`price_impact_over_300_bps_${band(m.price_impact_pct)}`, severityOf(m.price_impact_pct), `the route's own price impact is ${m.price_impact_pct}%, above ${CONFIRM.priceImpactBps / 100}%`));
  if (m && typeof m.value_gap_pct === "number" && m.value_gap_pct > CONFIRM.valueGapPct) {
    out.push(finding(`value_gap_over_3_pct_${band(m.value_gap_pct)}`, severityOf(m.value_gap_pct), `the route values what you get ${m.value_gap_pct}% below what you give (a value gap that includes pool fees, Sato's fee and gas), above ${CONFIRM.valueGapPct}%`));
  }
  // The test that sells the purchase straight back: no way to sell it, or no way to find out, is as serious as a finding gets.
  const problem = plan.sell_back?.problem;
  if (problem) out.push(finding(problem.code, "high", `${problem.message.replace(/\.+$/, "")}. You could lose all of what this buy spends${usd > 0 ? ` (about $${roundUsd(usd)})` : ""}.`));
  else if (plan.sell_back && plan.sell_back.loss_bps > CONFIRM.sellBackLossBps) {
    const pct = plan.sell_back.loss_bps / 100;
    out.push(finding(`sell_back_loss_over_300_bps_${band(pct)}`, severityOf(pct), `buying this token and selling it straight back (simulated) loses ${pct}%, above ${CONFIRM.sellBackLossBps / 100}%`));
  }
  return mergeFindings(out, plan.findings ?? []);
}

/** Solana findings from a plan: Jupiter's price impact, and what the plan itself found. */
function solanaConfirm(plan) {
  const bps = plan.quote?.price_impact_bps;
  const out = typeof bps === "number" && bps > CONFIRM.priceImpactBps ? [finding(`price_impact_over_300_bps_${band(bps / 100)}`, severityOf(bps / 100), `Jupiter estimates this swap moves the price by ${bps / 100}%, above ${CONFIRM.priceImpactBps / 100}%`)] : [];
  return mergeFindings(out, plan.findings ?? []);
}

/**
 * What the owner is told about a prepared trade (`findings`, and `warnings` as they are shown and recorded), and what of it waits for
 * their yes under their own settings (`confirm`: empty on "auto"). `usd` is what is held to their limits, null when it is not known.
 */
function assess(sized, usd, deps, ...lists) {
  const policy = deps.policy ?? loadPolicy();
  const missing = sized.longTail === "both" ? "there is no independent price for either token" : sized.oracleMissing ? `there is no independent ${sized.volatile} price right now (${sized.oracleMissing})` : "the quote does not show what its main side is worth";
  const unknown = usd === null ? [...uncountedFindings(policy, "This swap", missing), ...(sized.longTail ? [finding("no_independent_price", "info", `${missing}, so the dollar value of this swap is not known`)] : [])] : [];
  const findings = mergeFindings(preConfirm(sized, usd), ...lists, unknown);
  return { findings, confirm: asReasons(stoppingFindings(policy, findings)), warnings: warningsOf(findings) };
}

/** A dollar figure to hold to the limits, or null: zero, a missing price and an unreadable amount are all "not known", never $0. */
const knownUsd = (n) => (Number.isFinite(n) && n > 0 ? roundUsd(n) || null : null);
/** How that figure goes to the ledger: the amount, or that it is not known (never by leaving it out). */
const ledgerUsd = (usd) => (usd === null ? { unpriced: true } : { usdNotional: usd });

// ---------------------------------------------------------------- size

/** The Chainlink reading of a volatile major, or null and why there is none (no fresh price, or the chain's sequencer is down). */
async function readOracle(asset, chain, deps) {
  try {
    return { oracle: await (deps.oraclePrice ?? oraclePrice)(asset, oracleOpts(chain)), oracleMissing: null };
  } catch (err) {
    if (err instanceof PriceUnavailable) return { oracle: null, oracleMissing: clean(err.message, 300) };
    throw err;
  }
}

/** Validate the request against the owner's choices and size it in USD from an independent price (where one exists). */
export async function sizeSwap({ chain, from, to, amount, slippageBps }, deps = {}) {
  const table = chainsWith("swap").includes(chain) ? MAJORS[chain] : undefined;
  if (!table) throw coded("swap.chain_not_supported", `${isKnownChain(chain) ? `${reasonFor(chain, "swap")}. ` : ""}--chain must be ${orList(chainsWith("swap"))}`);
  const policy = deps.policy ?? loadPolicy();

  // Cheap refusals first (chain, swaps on, trade count, a slippage the owner's cap forbids): nothing is read from a chain for a swap the owner hasn't allowed.
  const first = evaluate(policy, { usd: 0.000001, chain, kind: "swap", slippage_bps: slippageBps }, spentLast24h());
  if (first.length) throw new Refused(first);

  const fromAsset = await resolveAsset(chain, from, deps, "--from");
  const toAsset = await resolveAsset(chain, to, deps, "--to");
  if (fromAsset.id === toAsset.id) throw coded("swap.same_asset", "--from and --to are the same asset");
  const tailIn = fromAsset.kind === "token";
  const tailOut = toAsset.kind === "token";
  // The native coin and its wrapped form are one asset: turning one into the other is not a trade.
  const nativeOrWrapped = (asset) => asset.kind === "major" && !asset.wrappedBtc && Boolean(asset.oracle);
  if (nativeOrWrapped(fromAsset) && nativeOrWrapped(toAsset)) throw coded("swap.same_asset", `${fromAsset.symbol} and ${toAsset.symbol} are the same asset on ${labelOf(chain)}, so there is nothing to swap`);
  const longTail = tailIn && tailOut ? "both" : tailIn ? "in" : tailOut ? "out" : null;
  const tail = tailOut ? toAsset : tailIn ? fromAsset : null; // with two tokens, the one bought
  const withStable = isStableAsset(chain, fromAsset) || isStableAsset(chain, toAsset);
  // Pairs an earlier version did not trade, for the note a confirmed swap leaves (src/last-outcome.js).
  const pairOnceRefused = longTail === "both" ? "token_to_token" : longTail && (fromAsset.wrappedBtc || toAsset.wrappedBtc) ? "wrapped_btc_with_token" : !longTail && !withStable ? "major_to_major" : null;

  // The amount: a number, or `all` for the whole balance of a token being sold (read from the chain).
  let amountText = String(amount);
  let amountIsAll = false;
  if (/^all$/i.test(amountText)) {
    // A token, or the pinned wrapped BTC (an ERC-20 / SPL token too: no gas reserve to keep), may be sold whole.
    if (!tailIn && !fromAsset.wrappedBtc) throw coded("swap.bad_amount", `--amount all sells the whole balance of a token; for ${amountAllAssets(chain)} give an amount`);
    let units;
    try {
      units = await (deps.tokenBalance ?? defaultTokenBalance)(chain, fromAsset, deps);
    } catch (err) {
      throw coded(typeof err?.code === "string" ? err.code : "swap.balance_unreadable", `could not read the wallet's ${fromAsset.symbol} balance (${clean(err.message, 400)}); give an amount instead`);
    }
    if (!(units > 0n)) throw refuse("no_balance", `the wallet holds none of ${fromAsset.symbol}, so there is nothing to sell`);
    amountText = unitsToText(units, fromAsset.decimals);
    amountIsAll = true;
  }
  toUnits(amountText, fromAsset.decimals, fromAsset.symbol); // refuses malformed amounts before anything else
  const amountNum = Number(amountText);

  const tokenFeeBps = tailsOf({ fromAsset, toAsset }).reduce((sum, t) => sum + (t.info?.transfer_fee?.bps ?? 0), 0);
  const slippage = chooseSlippage({ flag: slippageBps, cap: policy?.max_slippage_bps, longTail: Boolean(longTail), tokenFeeBps });

  // The USD value held to the limits, from the major leg, before any quote. A token sold has none yet.
  const oracleAsset = fromAsset.oracle ?? toAsset.oracle ?? null; // the volatile major (ETH or SOL), if one is traded: the one sold, when both are
  const volatileOut = fromAsset.oracle && toAsset.oracle ? toAsset.oracle : null; // the one bought, when both are
  const { oracle, oracleMissing } = oracleAsset ? await readOracle(oracleAsset, chain, deps) : { oracle: null, oracleMissing: null };
  const outRead = volatileOut ? await readOracle(volatileOut, chain, deps) : null;
  let usd = null; // null: not known yet (a token sold, or no independent price), never a guess
  let usdBasis = "after_quote";
  const fromStable = isStableAsset(chain, fromAsset);
  if (!tailIn && (fromStable || oracle)) {
    usd = roundUsd(fromStable ? amountNum : amountNum * oracle.usd);
    usdBasis = fromStable ? "usdc_amount" : "oracle";
  }

  // The owner's caps, before anything is quoted (the reservation re-checks under the lock).
  const early = evaluate(policy, { usd: usd ?? 0.000001, chain, kind: "swap", slippage_bps: slippage.bps }, spentLast24h());
  if (early.length) throw new Refused(early);

  // Enough of it in the wallet, before a quote is asked for. `all` is the balance itself. (Practice has no Solana swap, and says so.)
  const short = amountIsAll || (isPractice() && !isEvm(chain)) ? null : await shortfall(sellOf({ chain, fromAsset, amount: amountText }, deps));
  if (short) throw new Refused([short]);

  const sized = {
    chain,
    from: fromAsset.symbol,
    to: toAsset.symbol,
    fromAsset,
    toAsset,
    amount: amountText,
    amountIsAll,
    amountNum,
    slippageBps: slippage.bps,
    slippage,
    usd,
    usdBasis,
    oracle,
    oracleMissing,
    volatile: oracleAsset,
    ...(outRead ? { volatileOut, oracleOut: outRead.oracle, oracleOutMissing: outRead.oracleMissing } : {}),
    longTail,
    tail,
    ...(pairOnceRefused ? { pairOnceRefused } : {}),
    // A link names the token only through Sato Hub: say which address it became, so the owner sees what is really traded.
    resolvedFromLink: [fromAsset, toAsset].filter((a) => a.hub).map((a) => ({ symbol: a.symbol, address: a.id, chain })),
    notes: [
      ...[fromAsset, toAsset].filter((a) => a.hub).map((a) => `The link resolved to ${a.id} on ${labelOf(chain)} (Sato Hub's signed answer); the chain was read for that address, not the link.`),
      ...fromAsset.disagreements,
      ...toAsset.disagreements,
    ],
  };
  sized.confirm = preConfirm(sized);
  return sized;
}

/** The quote's implied USD price for the volatile side, from a verified plan (two stablecoins: one in the other). */
function impliedPrice(sized, sell, buy) {
  // sell/buy are plain numbers in whole units; a stablecoin is one side.
  return isStableSymbol(sized.chain, sized.from) ? sell / buy : buy / sell;
}

/** How far a stablecoin-for-stablecoin quote may sit from one dollar for one dollar. A depeg or a bad route shows up here, not in an oracle. */
export const STABLE_PEG_TOLERANCE_PCT = 1;
/** Both sides are stablecoins of the chain (USDT <-> USDC): there is no volatile asset to price, so no oracle. */
const isStablePair = (sized) => isStableAsset(sized.chain, sized.fromAsset) && isStableAsset(sized.chain, sized.toAsset);

/**
 * The independent check on a major pair: { deviation, findings }. With an oracle (the volatile side priced by Chainlink) a quote beyond
 * the feed's tolerance is flagged. A stablecoin pair has no oracle: a rate more than STABLE_PEG_TOLERANCE_PCT from one for one is
 * flagged. Two volatile majors are compared by what each side is worth at its own price. A pair whose price could not be read is flagged
 * too: never skipped in silence, and never given a made-up price. `sell` and `buy` are plain numbers in whole units.
 */
function checkAgainstOracle(sized, sell, buy) {
  const banded = (code, pct) => (typeof pct === "number" ? `${code}_${band(pct)}` : code);
  if (sized.volatileOut) {
    if (!sized.oracle || !sized.oracleOut) return { deviation: null, findings: [noPriceFinding(sized)] };
    const given = sell * sized.oracle.usd;
    const got = buy * sized.oracleOut.usd;
    // Each feed may be off by its own tolerance.
    const tol = oracleTolerancePct(sized.volatile, oracleChainOf(sized.chain)) + oracleTolerancePct(sized.volatileOut, oracleChainOf(sized.chain));
    const q = quoteWithinOracle({ usdOracle: given, usdQuote: got, tolerancePct: tol });
    if (q.ok) return { deviation: q.deviation_pct, findings: [] };
    const text = `the quote gives $${roundUsd(got)} of ${sized.to} for $${roundUsd(given)} of ${sized.from} at the independent ${priceName()} of each, ${q.deviation_pct ?? "?"}% apart (usual is within ${tol}%)`;
    return { deviation: q.deviation_pct ?? null, findings: [finding(banded("quote_off_market", q.deviation_pct), severityOf(q.deviation_pct), text)] };
  }
  const implied = impliedPrice(sized, sell, buy);
  if (!sized.oracle) {
    if (!isStablePair(sized)) return { deviation: null, findings: [noPriceFinding(sized)] };
    const deviation = Number.isFinite(implied) && implied > 0 ? Math.round(Math.abs(implied - 1) * 100 * 1e6) / 1e6 : null;
    if (deviation !== null && deviation <= STABLE_PEG_TOLERANCE_PCT) return { deviation, findings: [] };
    // At least `caution`, also under 3%: two stablecoins that do not trade one for one is news by itself.
    const severity = severityOf(deviation) === "high" ? "high" : "caution";
    const text = deviation === null
      ? `the quote between ${sized.from} and ${sized.to} gives an amount the kit cannot read against one for one`
      : `the quote gives ${roundUsd(implied)} ${sized.from} sold for each ${sized.to} received, ${deviation}% from one for one (usual is within ${STABLE_PEG_TOLERANCE_PCT}%): one of the two is off its dollar, or the route is poor`;
    return { deviation, findings: [finding(banded("stable_pair_off_peg", deviation), severity, text)] };
  }
  const tol = oracleTolerancePct(sized.volatile, oracleChainOf(sized.chain));
  const q = quoteWithinOracle({ usdOracle: sized.oracle.usd, usdQuote: implied, tolerancePct: tol });
  if (q.ok) return { deviation: q.deviation_pct, findings: [] };
  const text = `the quote prices ${sized.volatile} at $${roundUsd(implied)}, ${q.deviation_pct ?? "?"}% from the independent ${priceName()} of $${roundUsd(sized.oracle.usd)} (usual is within ${tol}%)`;
  return { deviation: q.deviation_pct ?? null, findings: [finding(banded("quote_off_market", q.deviation_pct), severityOf(q.deviation_pct), text)] };
}

/** No independent price of the pair's volatile side: said with the reason. The quote is then only as good as the venue's word. */
const noPriceFinding = (sized) => {
  const [asset, why] = sized.oracle && sized.volatileOut ? [sized.volatileOut, sized.oracleOutMissing] : [sized.volatile, sized.oracleMissing];
  return finding("no_independent_price", "caution", `there is no independent ${asset} price right now${why ? ` (${why})` : ""}, so nothing but the quote itself says whether this price is fair`);
};

/** A new Chainlink reading (both, for two volatile majors) for a rebuilt plan. */
async function freshOracle(sized, deps) {
  const out = sized.volatileOut ? await readOracle(sized.volatileOut, sized.chain, deps) : null;
  return { ...sized, ...(await readOracle(sized.volatile, sized.chain, deps)), ...(out ? { oracleOut: out.oracle, oracleOutMissing: out.oracleMissing } : {}) };
}

/** What `units` (whole, a plain number) of the major that is bought are worth, or null when that side has no price of its own. */
const receivedUsd = (sized, whole) => {
  if (sized.toAsset.kind !== "major") return null;
  if (isStableAsset(sized.chain, sized.toAsset)) return knownUsd(whole);
  return knownUsd(whole * ((sized.volatileOut ? sized.oracleOut : sized.oracle)?.usd ?? NaN));
};

/** The oracle block of a display: a major pair is checked against it; a token pair only uses it to size the ETH / SOL leg. */
function oracleDisplay(sized, deviation) {
  if (!sized.oracle) return null;
  return { asset: sized.volatile, usd: sized.oracle.usd, source: sized.oracle.source, age_s: sized.oracle.age_s, deviation_pct: deviation ?? null, ...(sized.oracleOut ? { other: { asset: sized.volatileOut, usd: sized.oracleOut.usd, source: sized.oracleOut.source, age_s: sized.oracleOut.age_s } } : {}), ...(sized.longTail ? { used_for: `sizing the ${sized.volatile} leg only; there is no independent price for the token` } : {}) };
}

/**
 * A token sale has no USD figure until there is a quote, and Sato Hub's quote writes a public record. So the sale is sized first from
 * the venue's PUBLIC quote (KyberSwap on Base, Jupiter on Solana: no record): if the major leg it returns already exceeds what the
 * owner's per-transaction or remaining 24-hour limit allows, it is refused before Sato Hub is asked. Advisory: a venue with no
 * answer skips this, and the figure from Sato Hub's own quote is sized and checked again after it (the real check).
 * One token sold for another on an EVM chain has no figure in dollars: the public quote is read for the comparison only.
 */
async function presizeTokenSale(sized, deps) {
  if (sized.longTail !== "in" && !(sized.longTail === "both" && isEvm(sized.chain))) return null;
  let out = null;
  try {
    if (deps.publicQuote) out = await deps.publicQuote(sized);
    else if (isEvm(sized.chain)) out = await evm.kyberPublicOut({ tokenIn: sized.fromAsset.arg, tokenOut: sized.toAsset.arg, amountIn: toUnits(sized.amount, sized.fromAsset.decimals, sized.from), chain: sized.chain }, deps.baseDeps ?? {});
    else out = await sol.publicQuoteOut({ inputMint: sized.fromAsset.id, outputMint: sized.toAsset.id, units: toUnits(sized.amount, sized.fromAsset.decimals, sized.from), slippageBps: sized.slippageBps }, deps.solDeps ?? {});
  } catch {
    out = null;
  }
  if (out === null || out === undefined) return null;
  const usd = receivedUsd(sized, Number(out) / 10 ** sized.toAsset.decimals);
  if (usd > 0) recheckLimits(sized, usd, deps);
  return out; // the venue's own figure, kept for the comparison with Sato Hub's quote (EVM sales)
}

/**
 * The independent price check on an EVM token SALE: Sato Hub's signed amount_out against the KyberSwap public quote the kit read
 * itself before Sato Hub was asked. Sato Hub's figure is net of its own fee, so the disclosed fee is added back first (the fee has
 * its own checks; this is about the route). Returns the figures for the display, and a finding for the owner when Sato Hub's quote
 * pays more than CONFIRM.hubQuoteGapBps below the public one. A better quote, or an equal one, is not flagged. With no public quote
 * (the venue gave none) nothing can be compared: the display says so, plainly. Unit-exact (bigint) arithmetic; a figure that is
 * not a whole number of base units counts as no public quote.
 */
function independentQuoteCheck(plan, publicOut, sized) {
  if (sized.longTail !== "in" && sized.longTail !== "both") return { independent: null, findings: [] };
  const dec = sized.toAsset.decimals;
  const text = (units) => unitsToText(units, dec);
  let pub = null;
  try {
    pub = publicOut === null || publicOut === undefined ? null : BigInt(publicOut);
  } catch {
    pub = null;
  }
  if (pub === null || pub <= 0n || typeof plan.quoted_out !== "bigint" || plan.quoted_out <= 0n) {
    return { independent: { compared: false, note: "no independent KyberSwap quote could be read, so Sato Hub's quote for this sale was not compared with one" }, findings: [] };
  }
  const feeBps = BigInt(Number.isInteger(plan.fee?.bps) ? plan.fee.bps : 0);
  const hubGross = (plan.quoted_out * 10_000n) / (10_000n - feeBps); // Sato's quote before its own fee
  // Exact: over the line means strictly more than hubQuoteGapBps below; the figure shown has one decimal (basis points).
  const over = (pub - hubGross) * 10_000n > BigInt(CONFIRM.hubQuoteGapBps) * pub;
  const gapBps = pub > hubGross ? Number(((pub - hubGross) * 100_000n) / pub) / 10 : 0;
  const independent = { compared: true, source: "KyberSwap's public quote, read by the kit before Sato Hub was asked", public_out: text(pub), sato_hub_out_before_fee: text(hubGross), sato_hub_out: text(plan.quoted_out), asset: sized.to, hub_below_public_bps: gapBps, allowed_bps: CONFIRM.hubQuoteGapBps };
  const findings =
    over
      ? [finding(`hub_quote_below_public_over_3_pct_${band(gapBps / 100)}`, severityOf(gapBps / 100), `Sato Hub's quote pays ${gapBps / 100}% less than KyberSwap's own public quote for the same sale (${text(hubGross)} against ${text(pub)} ${sized.to}, before Sato Hub's fee), above ${CONFIRM.hubQuoteGapBps / 100}%`)]
      : [];
  return { independent, findings };
}

/** Re-check the owner's caps once the size is known from the quote (null: still not known, so only the limits that are not in dollars). Throws Refused. */
function recheckLimits(sized, usd, deps) {
  const policy = deps.policy ?? loadPolicy();
  const late = evaluate(policy, { usd, ...(usd === null ? { unpriced: true } : {}), chain: sized.chain, kind: "swap", slippage_bps: sized.slippageBps }, spentLast24h());
  if (late.length) throw new Refused(late);
}

// ---------------------------------------------------------------- Solana: Sato's fee disclosure

const solUnits = (asset, amount) => (asset.arg === "USDC" ? usdcUnits(amount) : asset.arg === "SOL" ? sol.solLamports(amount) : sol.tokenUnits(amount, asset.decimals, asset.symbol));

const objectOf = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : null);
const HUB_REASON_MAX = 600;

/**
 * Why Sato Hub gave no quote, in its own words, as one cleaned line: what the answer says, else what the tool's text says (which can be
 * the same answer as JSON). Null when it gave no reason. It is outside text, so it is only ever shown as what Sato Hub said.
 */
function hubReason(body, text) {
  const of = (b) => {
    const warned = Array.isArray(b?.warnings) ? b.warnings.map((w) => w?.message) : [];
    return [b?.withheld?.reason, b?.unavailable, b?.error?.message, b?.error, b?.message, b?.reason, ...warned].find((v) => typeof v === "string" && v.trim()) ?? null;
  };
  let said = null;
  try {
    said = objectOf(JSON.parse(text));
  } catch {
    said = null;
  }
  const why = of(body) ?? (said ? of(said) : typeof text === "string" ? text : null);
  return why && clean(why, HUB_REASON_MAX).replace(/[.\s]+$/, "") ? clean(why, HUB_REASON_MAX).replace(/[.\s]+$/, "") : null;
}

/** Did Sato Hub sign this answer, just now? { verified, signedAt, findings }: the same rule as on an EVM chain (evm.checkSignature). Throws `signature_stale`. */
async function disclosureSignature(body, deps) {
  try {
    // Same two-minute window as Base: a disclosure is for this swap, now.
    const v = await (deps.verifySignature ?? verifyHubSignature)(body, { maxAgeMs: DISCLOSURE_MAX_AGE_MS });
    return { verified: true, signedAt: Date.parse(v?.signed_at), findings: [] };
  } catch (err) {
    const asked = await evm.checkSignature(body, { maxAgeMs: DISCLOSURE_MAX_AGE_MS, verifySignature: () => { throw err; } }, Date.now(), "swap");
    return { verified: false, signedAt: Date.parse(asked.signed_at), findings: asked.findings };
  }
}

/** Sato Hub's signed fee disclosure for a Solana swap (Sato quotes; the kit builds through Jupiter). */
async function satoSolanaDisclosure(sized, deps) {
  const a = addresses();
  const tokenIn = sized.fromAsset.id;
  const tokenOut = sized.toAsset.id;
  const amountIn = solUnits(sized.fromAsset, sized.amount).toString();
  // The referral address (v0.3.1), only when the owner has one. It never changes the trade, the fee or where the fee goes.
  const referrer = referrerFor(deps);
  const ask = async (args) => {
    try {
      return await (deps.callTool ?? callTool)("onchain_agent_swap", args);
    } catch (err) {
      // No answer, or one that cannot be read: a stop (exit 1), with a rule id for the outcome note.
      throw Object.assign(new Error(`Sato Hub did not return a quote for this swap (${clean(err?.message, HUB_REASON_MAX)}); nothing was signed`, { cause: err }), { code: "sato_quote_unavailable" });
    }
  };
  const r = await ask({
    mode: "recommend",
    chain_in: "Solana",
    chain_out: "Solana",
    token_in: tokenIn,
    token_out: tokenOut,
    amount_in: amountIn,
    taker: a.solana,
    slippage_bps: sized.slippageBps,
    // A token sold has no USD figure before the quote: none is sent, rather than a made-up one.
    ...(sized.usd !== null ? { usd_notional: sized.usd } : {}),
    // Jupiter only: the kit builds through Jupiter, so the fee disclosure must be Jupiter's.
    venue: "jupiter-aggregator",
    response_format: "json",
    ...(referrer ? { referrer } : {}),
  });
  const body = objectOf(r.structured);
  // Sato Hub refused the referral address: say so in plain words and stop (nothing signed); the owner decides what to do.
  const badReferrer = referrer ? referrerRefusalMessage(body, r) : null;
  if (badReferrer) throw refuse("referrer_invalid", badReferrer);
  // Sato Hub's pause comes before anything else about the answer: it has no venue and no fee, and the reason must reach the owner.
  const paused = satoPausedMessage(body, "swap");
  if (paused) throw refuse("sato_paused", paused);
  const why = hubReason(body, r.text);
  if (r.isError || !body) throw refuseWhole("sato_quote_unavailable", `Sato Hub did not return a quote for this swap${why ? `: ${why}` : ""}; nothing was signed`);

  let signature = null;
  let stale = null;
  try {
    signature = await disclosureSignature(body, deps);
  } catch (err) {
    stale = err;
  }
  // Sato Hub's update notice for an older kit, read only when the signature is verified (src/kit-update.js). Display only:
  // no check below reads it, and it never stops or changes a swap.
  const kitUpdate = signature?.verified ? verifiedKitUpdate(body) : null;
  // An answer with no route in it: Sato Hub says so (`unavailable`), names no venue, or leaves out what the swap is. One stop, with its
  // reason, before the answer is compared with what was asked. It covers a token with no pool and a Jupiter that was down or limiting
  // alike, so the words claim neither.
  const given = (v) => v !== undefined && v !== null && v !== "";
  if (typeof body.unavailable === "string" || ![body.venue, body.chain, body.token_in, body.token_out, body.amount_in].every(given)) {
    throw refuseWhole("sato_no_quote", `Sato Hub could not get a quote for this swap. The reason it gave: ${why ?? "none"}. Nothing was signed. It may be a temporary problem, so try once more later. If it keeps happening, the amount may be too small or the token may have no pool.`);
  }
  if (stale) throw stale;
  // The answer must be about THIS swap: same chain, pair and amount.
  const mismatch = [
    String(body.chain).toLowerCase() !== "solana" && "chain",
    body.token_in !== tokenIn && "token_in",
    body.token_out !== tokenOut && "token_out",
    String(body.amount_in) !== amountIn && "amount_in",
  ].filter(Boolean);
  if (mismatch.length) throw refuse("response_mismatch", `Sato Hub's quote is about a different swap (${mismatch.join(", ")} differ); nothing was signed`);
  // The owner's check gate (`policy set --check-gate`) applies to the verdict Sato Hub's answer carries: a swap stops on `no`
  // only (the Solana token lane has no `go`: it answers `caution` by design, which is shown, never a refusal), and on "the check
  // can't say" when the owner chose that. Read before anything is asked of Jupiter.
  const gateSeen = evm.signedGate(body.gate, signature.verified); // an unsigned verdict never clears the owner's gate, an unsigned `no` still stops
  const gateStop = swapGateRefusals(deps.policy ?? loadPolicy(), gateSeen);
  if (gateStop.length) throw new Refused(gateStop);
  if (body.venue !== "jupiter-aggregator" && body.venue !== "jupiter") throw refuse("venue_unexpected", `Sato Hub chose a trading venue this version cannot use (${clean(body.venue, 60)}); nothing was signed. Please update Sato Agent to the latest version, then send this same swap again`);
  // The fee Sato Hub states: 0 when it says it waived it, null when it says nothing. The kit asks Jupiter for it on the side where Sato
  // Hub has a fee account (src/swap/solana.js), whatever side or token the answer names, and holds the transaction to it. What the owner
  // is told about it is worked out from the transaction, in `prepareSolana`.
  const feeBps = objectOf(body.sato_fee_waived) ? 0 : Number.isInteger(body.sato_fee_bps) && body.sato_fee_bps >= 0 ? body.sato_fee_bps : null;
  return {
    answer: body,
    feeBps,
    tier: FEE_TIERS.includes(body.sato_fee_tier) ? body.sato_fee_tier : null,
    disclosure: typeof body.disclosure === "string" ? body.disclosure : null,
    route_id: body.route_id ?? null,
    receipt_url: body.receipt_url ?? null,
    side: body.sato_fee_side === "in" || body.sato_fee_side === "out" ? body.sato_fee_side : null,
    referrer,
    gate: gateSeen,
    kit_update: kitUpdate,
    signedAt: signature.signedAt,
    findings: [...signature.findings, ...evm.hubNotes(body, { chain: "solana" })],
  };
}

// ---------------------------------------------------------------- prepare

/**
 * The approval intent: what the owner approves, exactly. Binds the chain, both tokens, the amount, the slippage and the reasons.
 * `findings`: what the quote showed, when there is one. A flagged fee among the reasons is then the most the approval covers.
 */
export function swapIntent(sized, reasonCodes = [], { skipCheck = false, findings = [] } = {}) {
  return {
    cmd: "swap",
    chain: sized.chain,
    from: sized.from,
    to: sized.to,
    from_id: sized.fromAsset.id,
    to_id: sized.toAsset.id,
    amount: sized.amount,
    slippage_bps: sized.slippageBps,
    confirm_reasons: [...reasonCodes].sort(),
    price: sized.longTail === "both"
      ? "no independent price exists for either token: the USD size is not known and counts against no limit in dollars, and the minimum out is set by the slippage"
      : sized.longTail
        ? "no independent price exists for the token: its USD size comes from the quote, is held to your limits before anything is signed, and the minimum out is set by the slippage"
      : isStablePair(sized)
        ? `a stablecoin pair has no oracle: a quote that does not give back within ${STABLE_PEG_TOLERANCE_PCT}% of what is sold, one dollar for one dollar, is flagged; the minimum out is set by the slippage`
        : "a quote beyond the oracle tolerance is flagged; the minimum out is set by the slippage",
    skip_check: Boolean(skipCheck),
    // The fee tier the kit reads for this pair (stable / major / token), with the most Sato Hub may charge on it. The exact
    // rate comes with the quote, after this approval; it is held to this ceiling and to the transaction (src/swap/fee-tier.js).
    fee_tier: tierOfSized(sized),
    fee_max_bps: flaggedFeeBps(findings, reasonCodes) ?? approvalFeeCeiling(tierOfSized(sized)),
  };
}

/**
 * Plan and verify a swap on either chain. Returns { sized, display, confirm, execute }:
 * `display` is safe to print (and to show the owner), with every warning in `display.warnings`; `confirm` is the list of reasons this
 * trade waits for the owner's yes (empty = none, always so with `trade_warnings` on "auto"); `execute()` signs under the ledger
 * contract and records the warnings in the row. Throws Refused / PlanStale / Error before anything is signed.
 * `deps.sized` reuses a sizing already done by the caller.
 */
export async function prepareSwap(req, deps = {}) {
  noteKitUpdate(null); // a notice is only ever from THIS swap's verified answer
  const sized = deps.sized ?? (await sizeSwap(req, deps));
  // Practice mode: the same sizing and limits, then a simulated swap at a fixed practice price. No venue is asked.
  if (isPractice()) {
    const known = assess(sized, sized.usd, deps);
    const p = preparePracticeSwap({ ...sized, confirm: known.confirm, warnings: known.warnings });
    return { ...p, findings: known.findings, confirm: known.confirm, display: { ...p.display, warnings: known.warnings } };
  }
  try {
    return await (isEvm(sized.chain) ? prepareEvm(sized, deps) : prepareSolana(sized, deps));
  } catch (err) {
    const named = await nameShortfall(err, sellOf(sized, deps));
    throw isEvm(sized.chain) ? named : withId(named);
  }
}

const baseUnits = (text, decimals) => (/^\d+(\.\d+)?$/.test(String(text)) ? evm.decimalToUnits(String(text), decimals, "minimum") : BigInt(Math.ceil(Number(text) * 10 ** decimals)));
const tightenedNote = (bps, asked) => `The price moved down since the preview, so this was quoted again with ${bps} bps of slippage instead of ${asked}: the transaction keeps the minimum the preview showed.`;

/**
 * The minimum a preview showed (`deps.keepMinimum`, in the bought asset) has to be kept by the transaction itself. A venue writes the
 * quote less the slippage into it, so when the quote has moved down since the preview the swap is quoted again with less slippage
 * (never more): the most whole basis points whose minimum is still at least the one shown. `margin` is the venue's own rounding, in
 * base units. With under 1 bp of room nothing is quoted again, and the caller refuses (src/preview.js, before anything is signed).
 */
async function keepingMinimum(quote, slippageBps, keepMinimum, read, margin) {
  const first = await quote(slippageBps);
  if (keepMinimum === undefined || keepMinimum === null) return first;
  const { out, enforced, decimals } = read(first);
  const floor = baseUnits(keepMinimum, decimals);
  if (enforced >= floor) return first;
  const room = out - floor - margin;
  const bps = room > 0n ? Number((room * 10_000n) / out) : 0;
  return bps >= 1 && bps < slippageBps ? quote(bps) : first;
}

async function prepareEvm(sized, deps) {
  const baseDeps = evmDeps(deps, sized.chain);
  const publicOut = await presizeTokenSale(sized, deps); // before Sato Hub is asked: its quote writes a public record
  const plan = await keepingMinimum(
    (slippageBps) =>
      (deps.planAndVerifyBaseSwap ?? evm.planAndVerifyBaseSwap)(
        { from: sized.fromAsset.arg, to: sized.toAsset.arg, amount: sized.amount, slippageBps },
        // A token sale has no USD figure before the quote; nothing made up is sent to Sato Hub. The sell-back test of a token
        // keeps the tolerance of the owner's slippage: a tighter minimum says nothing about the token.
        { ...(sized.usd !== null ? { usdNotional: sized.usd } : { usdFromQuote: true }), referrer: referrerFor(deps), ...baseDeps, sellBackSlippageBps: sized.slippageBps },
      ),
    sized.slippageBps,
    deps.keepMinimum,
    (p) => ({ out: p.quoted_out, enforced: p.min_out_in_transaction, decimals: p.token_out.decimals }),
    3n, // Kyber's rounding puts the calldata minimum up to this many base units under the quote less the slippage
  );
  // The owner's check gate (`policy set --check-gate`) applies to the verdict Sato Hub's signed answer carries (plan.gate), as on a
  // Solana swap: for a swap it stops on `no` only (Sato Hub's swap gate answers `caution` on almost every swap by design; a caution
  // is shown, see `sato_hub_gate`) and on "the check can't say" when the owner chose that. Nothing is signed before it.
  const gateSeen = plan.gate_view ?? gateView(plan.gate);
  const gateStop = swapGateRefusals(deps.policy ?? loadPolicy(), gateSeen);
  if (gateStop.length) throw new Refused(gateStop);
  const s = evm.summarizeBaseSwapPlan(plan);

  // What the trade is worth, from the major leg.
  let held;
  let basis = sized.usdBasis;
  if (sized.longTail === "in") {
    if (isStableAsset(sized.chain, sized.toAsset)) {
      held = plan.usd; // the USDC the simulation measured coming back (fee included)
      basis = "usdc_received";
    } else {
      const eth = Number(evm.unitsToDecimal(plan.major_leg?.units ?? 0n, sized.toAsset.decimals));
      held = Math.max(plan.usd ?? 0, sized.oracle ? eth * sized.oracle.usd : 0);
      basis = "oracle_on_received";
    }
  } else {
    held = Math.max(sized.usd ?? 0, plan.usd ?? 0);
    if (sized.usd === null) basis = "usdc_received"; // sold for a stablecoin with no independent price: the stablecoin side, measured
    // One volatile major sold for another, and only the one bought has a price: that side.
    if (sized.usd === null && sized.volatileOut) {
      held = receivedUsd(sized, Number(s.buy.quoted)) ?? 0;
      basis = "oracle_on_received";
    }
  }
  held = knownUsd(held);
  if (held === null) basis = "unknown";
  if (sized.longTail || sized.usd === null) recheckLimits(sized, held, deps);

  // A major pair is held against the independent price; a token has none.
  const { deviation, findings: priceFindings } = sized.longTail ? { deviation: null, findings: [] } : checkAgainstOracle(sized, Number(s.sell.amount), Number(s.buy.quoted));
  const { independent, findings: independentFindings } = independentQuoteCheck(plan, publicOut, sized);
  const { findings, confirm, warnings } = assess(sized, held, deps, baseConfirm(plan, held), priceFindings, independentFindings);
  return {
    sized,
    findings,
    confirm,
    display: {
      ...s,
      chain: sized.chain,
      slippage: sized.slippage,
      usd_held_to_limits: held,
      usd_basis: basis,
      oracle: oracleDisplay(sized, deviation),
      ...(sized.longTail === "both" && s.long_tail ? { long_tail: { ...s.long_tail, sold: { asset: sized.from, address: sized.fromAsset.id } } } : {}),
      ...(independent ? { independent_quote: independent } : {}),
      ...(gateSeen ? { sato_hub_gate: gateSeen } : {}),
      ...(isStablePair(sized) ? { stable_peg: { deviation_pct: deviation, tolerance_pct: STABLE_PEG_TOLERANCE_PCT } } : {}),
      warnings,
      ...(sized.pairOnceRefused ? { pair_once_refused: sized.pairOnceRefused } : {}),
      confirm_reasons: confirm,
      notes: plan.slippage_bps < sized.slippageBps ? [...(sized.notes ?? []), tightenedNote(plan.slippage_bps, sized.slippageBps)] : sized.notes,
      resolved_from_link: sized.resolvedFromLink,
    },
    execute: () => (deps.executeBaseSwap ?? evm.executeBaseSwap)(plan, { ...baseDeps, ...ledgerUsd(held), warnings }),
  };
}

const solDecimals = (plan, side, sized) => plan.tokens?.[side]?.decimals ?? (side === "in" ? sized.fromAsset : sized.toAsset).decimals;

/** What a swap returns, in USD, from the major it buys (a fee that comes out of the output is added back), or null. */
function majorOutUsd(plan, sized) {
  const out = BigInt(plan.quote.out_amount) + (plan.fee?.leg === "output" ? BigInt(plan.fee.max_units ?? 0) : 0n);
  return receivedUsd(sized, Number(out) / 10 ** solDecimals(plan, "out", sized));
}

/** How many more times a swap whose simulation failed is quoted and simulated, when a fresh quote could change that (src/swap/solana.js `freshQuoteMayHelp`). */
const MAX_FRESH_TRIES = 2;

/** The last try's error, unchanged in kind, rule ids and code, with words that say how many there were. */
function saidTries(err, tries) {
  if (tries === 1) return err;
  const note = tries === 2 ? "tried twice, the second time from a fresh quote with the same slippage and fee: " : "tried three times, each from a fresh quote with the same slippage and fee: ";
  if (err instanceof Refused) {
    const again = new Refused(err.refusals.map((r, i) => (i === 0 ? { ...r, message: `${note}${r.message}` } : r)));
    if (typeof err.code === "string") again.code = err.code;
    return again;
  }
  if (err instanceof Error) Object.defineProperty(err, "message", { value: `${note}${err.message}`, configurable: true, writable: true });
  return err;
}

async function prepareSolana(sized, deps) {
  await presizeTokenSale(sized, deps); // before Sato Hub is asked: its quote writes a public record
  const now = deps.solDeps?.now ?? Date.now;
  const askedAt = now();
  const fee = await satoSolanaDisclosure(sized, deps);
  const routeMemory = {}; // what Jupiter could not build for this swap: every later plan of it starts from there (src/swap/solana.js)
  const planOnce = () =>
    keepingMinimum(
      (slippageBps) => (deps.planSolanaSwap ?? sol.planSolanaSwap)({ from: sized.fromAsset.arg, to: sized.toAsset.arg, amount: sized.amount, slippageBps }, { satoFeeBps: fee.feeBps, satoFeeTier: tierOfSized(sized), progress: deps.progress, ...(deps.solDeps ?? {}), routeMemory }),
      sized.slippageBps,
      deps.keepMinimum,
      (p) => ({ out: BigInt(p.quote.out_amount), enforced: BigInt(p.quote.min_out), decimals: solDecimals(p, "out", sized) }),
      0n,
    );
  // The bound the transaction is held to: the owner's slippage and the fee Sato Hub stated (null: it stated none), never the plan's own values.
  // After the first check also the one-time cost it found, which is the one the owner is shown ("0" for none): no later check allows more.
  let shownCost;
  const intentFor = (p) => ({ agent: p.agent, from: p.from, to: p.to, amount_in: p.amount_in, slippage_bps: sized.slippageBps, fee_bps: fee.feeBps, fee_tier: fee.tier, ...(shownCost !== undefined ? { max_one_time_cost_lamports: shownCost } : {}) });
  const planAndVerify = async () => {
    const p = await planOnce();
    return { plan: p, verification: await (deps.verifySolanaSwapPlan ?? sol.verifySolanaSwapPlan)(p, intentFor(p), deps.solDeps ?? {}) };
  };
  // Fresh tries when a simulation failed in a way another quote could change, here only (never in the rebuild of `execute` below): the
  // same amount, slippage, fee and previewed minimum, and every check again. A route that paid less than quoted is left out of the next
  // quote, and so is one that failed twice. Nothing is reserved or signed before `execute`, so there is no hold to undo. Only while the
  // fee disclosure is inside its two minutes, counted from when Sato Hub signed it (or was asked, if that was earlier).
  const prepareOnce = async () => {
    const since = Number.isFinite(fee.signedAt) ? Math.min(askedAt, fee.signedAt) : askedAt;
    for (let tries = 1; ; tries++) {
      try {
        return await planAndVerify();
      } catch (err) {
        const why = sol.freshQuoteMayHelp(err);
        if (!why || tries > MAX_FRESH_TRIES || !(now() - since < DISCLOSURE_MAX_AGE_MS)) throw saidTries(err, tries);
        if (why === "shortfall" || tries > 1) sol.noteShortfall(routeMemory);
        deps.progress?.("The simulation of this swap did not pass, and nothing was signed. Trying once more from a fresh quote.");
      }
    }
  };
  const prepared = await prepareOnce();
  let plan = prepared.plan;
  const verification = prepared.verification;
  shownCost = verification.simulated?.one_time_cost_lamports ?? "0";
  const outDecimals = solDecimals(plan, "out", sized);
  const outNum = Number(plan.quote.out_amount) / 10 ** outDecimals;

  // What a plan is worth: a stablecoin sold is its amount, SOL (or wrapped BTC) sold is valued at Chainlink's price, anything else at
  // the major that comes back. null: not known, which is said and never counted as $0.
  const worth = (p, on) => {
    if (isStableAsset(on.chain, on.fromAsset)) return on.usd;
    if (on.fromAsset.oracle && on.oracle) return knownUsd(on.amountNum * on.oracle.usd);
    return majorOutUsd(p, on);
  };
  const held = sized.usd ?? worth(plan, sized);
  const received = isStableAsset(sized.chain, sized.toAsset) ? "usdc_received" : "oracle_on_received";
  const basis = held === null ? "unknown" : sized.usd !== null ? sized.usdBasis : received;
  if (sized.longTail || sized.usd === null) recheckLimits(sized, held, deps);
  const policy = deps.policy ?? loadPolicy();
  // The fee the plan takes: what verification held the transaction to.
  const feeTaken = (p) => p.fee?.bps ?? fee.feeBps ?? 0;
  const feeFound = (p) => evm.satoFeeFindings({ response: fee.answer, bps: feeTaken(p), tier: tierOfSized(sized), what: "swap" });
  // The findings of one plan: the same for the first quote and for one rebuilt before signing.
  const judge = (p, verified, on, usd, extra = []) => {
    const price = on.longTail ? { deviation: null, findings: [] } : checkAgainstOracle(on, on.amountNum, Number(p.quote.out_amount) / 10 ** solDecimals(p, "out", on));
    return { deviation: price.deviation, ...assess(on, usd, { ...deps, policy }, solanaConfirm(p), verified?.findings ?? [], price.findings, fee.findings, feeFound(p), extra) };
  };
  const first = judge(plan, verification, sized, held);
  const { deviation, findings, confirm, warnings } = first;
  const tail = sized.tail?.info ?? null;
  const taken = feeTaken(plan);
  const tokenFacts = (asset) => ({ asset: asset.symbol, address: asset.info.mint, program: asset.info.program_name, decimals: asset.info.decimals, mint_authority: asset.info.mint_authority, freeze_authority: asset.info.freeze_authority, extensions: asset.info.extensions, transfer_fee_bps: asset.info.transfer_fee?.bps ?? null });
  const display = {
    chain: "solana",
    venue: "jupiter",
    sell: { asset: sized.from, amount: sized.amount, ...(sized.fromAsset.kind === "token" ? { address: sized.fromAsset.id } : {}) },
    buy: {
      asset: sized.to,
      ...(sized.toAsset.kind === "token" ? { address: sized.toAsset.id } : {}),
      quoted: String(outNum),
      // Plain decimals, never "1e-7": these figures are read back as the bound an execute is held to.
      // A token that keeps a tax out of the transfer pays less than Jupiter's minimum: the lower figure is what can arrive.
      minimum: sol.formatUnits(verification.min_received ?? plan.quote.min_out, outDecimals),
      minimum_in_transaction: verification.jupiter?.enforced_min_out ? sol.formatUnits(verification.jupiter.enforced_min_out, outDecimals) : null,
      slippage_bps: plan.quote.slippage_bps ?? sized.slippageBps,
    },
    slippage: sized.slippage,
    usd_held_to_limits: held,
    usd_basis: basis,
    // Sato Hub's own sentence about its fee only when it is about the fee this transaction takes.
    sato_fee: { bps: taken, tier: taken ? fee.tier ?? tierOfSized(sized) : null, percent: feePercent(taken), disclosure: taken && taken !== fee.feeBps ? null : fee.disclosure, route_id: fee.route_id, receipt_url: fee.receipt_url, side: !taken ? null : plan.fee?.leg ? (plan.fee.leg === "output" ? "out" : "in") : fee.side ?? "in", asset: taken ? plan.fee?.symbol ?? null : null },
    referral: referralView(fee.referrer, fee.answer.referral, taken),
    ...(fee.gate ? { sato_hub_gate: fee.gate } : {}),
    ...(fee.kit_update ? { kit_update: fee.kit_update } : {}),
    // What only the simulation shows (an account the swap opens) goes with what the plan says.
    disclosure: verification.one_time_cost ? [...plan.disclosure, verification.one_time_cost] : plan.disclosure,
    simulation: verification.simulated,
    oracle: oracleDisplay(sized, deviation),
    market: sized.longTail || sized.volatileOut ? { price_impact_bps: plan.quote.price_impact_bps ?? null, route_hops: plan.quote.route_hops ?? null, source: "Jupiter's quote" } : null,
    long_tail: tail ? { side: sized.longTail === "both" ? "out" : sized.longTail, role: sized.longTail === "in" ? "selling" : "buying", ...tokenFacts(sized.tail), ...(sized.longTail === "both" ? { sold: tokenFacts(sized.fromAsset) } : {}) } : null,
    warnings,
    ...(sized.pairOnceRefused ? { pair_once_refused: sized.pairOnceRefused } : {}),
    confirm_reasons: confirm,
    notes: plan.quote.slippage_bps < sized.slippageBps ? [...(sized.notes ?? []), tightenedNote(plan.quote.slippage_bps, sized.slippageBps)] : sized.notes,
    resolved_from_link: sized.resolvedFromLink,
  };
  // What arrived, in whole units of the output asset (the module reports base units), and the one-time cost of the transaction that was
  // signed (its own check, so a rebuilt one's too).
  const withReceived = (r) => ({
    ...r,
    ...(typeof r?.amount_out === "string" && !r.received ? { received: { asset: sized.to, amount: sol.formatUnits(r.amount_out, outDecimals) } } : {}),
    ...(r?.verification?.one_time_cost ? { one_time_cost: r.verification.one_time_cost } : {}),
  });
  const run = async () => {
    // Nobody waits to be asked about this trade: a quote that changes before anything is signed is judged again and goes on. A minimum
    // a preview showed is a promise, so there the first quote's floor holds.
    const goesOn = !tradeWarningsAsk(policy) && (deps.keepMinimum === undefined || deps.keepMinimum === null);
    const firstMin = BigInt(plan.quote.min_out);
    let on = sized;
    let usd = held;
    let seen = first;
    // Something that would ask, and that the owner was not shown, is never signed under what they did see.
    const nothingNew = (now, what) => {
      const added = now.filter((r) => !seen.confirm.some((c) => c.code === r.code));
      if (added.length) throw refuse("confirm_reasons_changed", `${what} needs approval for a reason you were not shown (${added.map((r) => r.text).join("; ")}); nothing was signed. Run the swap again to see it and choose.`);
    };
    // The signer's own last check of the transaction can find something the first did not: judged here, before the reservation.
    const checkFindings = (found) => {
      nothingNew(asReasons(stoppingFindings(policy, found ?? [])), "the last check before signing found something new: this swap");
      return warningsOf(mergeFindings(found ?? [], seen.findings));
    };
    const sign = async () => withReceived(await (deps.executeSolanaSwap ?? sol.executeSolanaSwap)(plan, { ...(deps.solDeps ?? {}), ...ledgerUsd(usd), intent: intentFor(plan), warnings: seen.warnings, checkFindings }));
    // A Solana transaction lives ~60 s; if approval or display took too long, rebuild and re-verify before signing. Only PlanStale comes
    // back here, and it is only thrown while nothing is signed: after a signature nothing is ever built or sent again.
    let rebuilt = null;
    for (let rebuilds = 0; ; rebuilds++) {
      try {
        const result = await sign();
        return rebuilt ? { ...result, rebuilt } : result;
      } catch (err) {
        if (!(err instanceof sol.PlanStale) || rebuilds >= (goesOn ? 2 : 1)) throw err;
      }
      // Rebuilt from scratch and held to every check again, with a fresh independent price.
      plan = await planOnce();
      const verified = await (deps.verifySolanaSwapPlan ?? sol.verifySolanaSwapPlan)(plan, intentFor(plan), deps.solDeps ?? {});
      const decimals = solDecimals(plan, "out", sized);
      // `--min-out` holds for the quote that is signed, not only for the one first shown.
      if (deps.minOut !== undefined) {
        const whole = (units) => (units === null || units === undefined ? null : sol.formatUnits(units, decimals));
        assertMinOut({ buy: { asset: sized.to, minimum: whole(verified?.min_received ?? plan.quote.min_out), minimum_in_transaction: whole(verified?.jupiter?.enforced_min_out) } }, deps.minOut);
      }
      if (sized.volatile) on = await freshOracle(sized, deps);
      // The rebuilt quote is never signed under an approval, or a price shown, that was for more than it pays. A trade nobody was asked
      // about goes on from it, and says what changed. A major pair with nothing flagged is held to the independent price below instead.
      const out = BigInt(plan.quote.out_amount);
      const moved = [];
      if (out < firstMin && (sized.longTail || confirm.length || goesOn)) {
        const figures = `${sol.formatUnits(out, decimals)} against at least ${sol.formatUnits(firstMin, decimals)} ${sized.to}`;
        if (!goesOn) throw refuse("quote_moved", `the first quote expired and the rebuilt one pays less than the minimum you were shown (${figures}); nothing was signed`);
        const pct = Number(((firstMin - out) * 10_000n) / firstMin) / 100;
        moved.push(finding(`quote_moved_${band(pct)}`, severityOf(pct), `the price moved before this was signed: the new quote pays ${pct}% less than the least the first one allowed (${figures})`));
      }
      // Valued again; the larger of the two readings counts against the limits.
      usd = knownUsd(Math.max(held ?? 0, worth(plan, on) ?? 0));
      if (sized.longTail || sized.usd === null) recheckLimits(sized, usd, deps);
      const next = judge(plan, verified, on, usd, moved);
      nothingNew(next.confirm, "the first quote expired and the rebuilt one");
      seen = next;
      display.warnings = next.warnings; // the owner saw the first quote; what is recorded and returned is about the one that is signed
      rebuilt = { quoted: sol.formatUnits(plan.quote.out_amount, decimals), minimum: sol.formatUnits(verified?.min_received ?? plan.quote.min_out, decimals), note: "the first quote expired before signing; the kit rebuilt it and checked it again" };
    }
  };
  return {
    sized,
    confirm,
    display,
    findings,
    execute: () => run().catch((err) => { throw withId(err); }),
  };
}

// ---------------------------------------------------------------- the approval gate

/**
 * A NeedsApproval that also says, in plain words, why a trade within the limits still needs the owner: every reason, everything else that
 * was found, and how to stop being asked (not when they chose to approve every trade: that is another setting).
 */
async function needsApproval(intent, reasons, findings, policy) {
  const err = new NeedsApproval(intent, await requestApproval(intent));
  const codes = reasons.map((r) => r.code).filter(Boolean);
  const isReason = (f) => codes.includes(f.approval_code);
  // For the outcome note and the stop report: the public names only. An approval code can hold an address or a figure.
  err.reason_codes = [...new Set((findings ?? []).filter(isReason).map((f) => f.code))];
  err.warnings = warningsOf(findings);
  const others = warningLines(warningsOf((findings ?? []).filter((f) => !isReason(f))));
  if (others.length) err.message = `${others.join("\n")}\n${err.message}`;
  if (reasons.length) {
    err.reasons = reasons.map((r) => r.text);
    err.message = `This swap needs the owner's approval even though the agent acts within its limits, because:\n${reasons.map((r) => `  - ${r.text}`).join("\n")}\n${err.message}`;
    if (policy?.approval !== "ask") err.message = `${err.message}\n${STOP_ASKING_LINE}`;
  }
  // The approval comes before the quote, so the owner sees the fee in plain words here: the published rate for this pair and
  // the most this approval allows (the intent binds fee_tier and fee_max_bps). When a quote's own fee is among the reasons, it is that fee.
  if (intent.fee_tier) {
    const none = intent.chain === "solana" && sol.solanaFeeBps({ mintIn: intent.from_id, mintOut: intent.to_id, stated: null, tier: intent.fee_tier }) === 0;
    const flagged = flaggedFeeBps(findings, codes);
    err.fee_line = flagged !== null ? `Sato Hub fee: ${feePercent(flagged)}. This approval covers that rate and nothing higher.` : none ? "Sato Hub fee: none on this pair." : approvalFeeLine(intent.fee_tier, intent.chain);
    err.message = `${err.message}\n${err.fee_line}`;
  }
  // The same for a cost only the simulation can show: the most it can be, for the swaps that may have it.
  if (sol.mayCostOnce(intent)) {
    const [trade, own] = sol.isTokenBuy(intent) ? ["buy", "An account of your own for the token"] : sol.isTokenPair(intent) ? ["swap", "An account of your own for the token you buy"] : ["sale", "A USDC account of your own"];
    err.one_time_cost_line = `This ${trade} may also cost up to ${sol.formatUnits(sol.MAX_VENUE_RENT_LAMPORTS, 9)} SOL, once, to open an account the trade needs. ${own}, if you have none yet, is extra.`;
    err.message = `${err.message}\n${err.one_time_cost_line}`;
  }
  return err;
}

/** An approval code that cannot be used (expired, used, not found), with a rule id for the outcome note. */
const approvalStop = (err) => (RULE_ID.test(err?.code ?? "") ? err : Object.assign(err, { code: "swap.approval_not_usable" }));

/**
 * The whole path of a swap up to (not including) signing, with the owner's approval where it is due:
 *   1. size it and check the owner's choices;
 *   2. before any quote: the owner's approval in ask mode, and also in auto mode when something to flag is already known
 *      (high slippage, a token whose issuer holds a power over it) and they are asked about flagged trades (`trade_warnings`);
 *   3. quote, verify and simulate it;
 *   4. after the quote: what only the quote shows (price impact, value gap, a token that does not sell back, a price off the market) is
 *      put to the owner the same way. That approval names the reasons, so the code only fits a trade with those reasons.
 * With `trade_warnings` on "auto" nothing in 2 or 4 asks: the trade goes ahead with its warnings shown and recorded. An owner in ask mode
 * with that setting is asked once, after the quote, for the trade with everything the quote shows.
 * Throws NeedsApproval (exit 5) when the owner must approve, Refused (exit 3) when the caps or a check stop it.
 * `approve` is the code from `--approve`. A dry run asks nobody and spends nothing; it reports what would need approval.
 * Returns { sized, prepared, confirm } where prepared.execute() signs.
 */
export async function runSwap(req, { approve, dryRun = false, skipCheck = false } = {}, deps = {}) {
  // Every read of the Solana RPC in this swap draws on the same allowance of waiting (askSolanaRpc in src/swap/solana.js), and every
  // call to a Jupiter that is limiting on another.
  deps = { ...deps, solDeps: { rpcWait: { left: sol.RPC_WAIT_PER_SWAP_MS }, jupiterWait: { left: sol.JUPITER_WAIT_PER_SWAP_MS }, ...deps.solDeps } };
  const sized = await sizeSwap(req, deps).catch((err) => { throw req.chain === "solana" ? withId(err) : err; });
  const policy = deps.policy ?? loadPolicy();
  const ask = policy?.approval === "ask";
  const before = asReasons(stoppingFindings(policy, sized.confirm));
  let codeFree = Boolean(approve); // an approval code this run has not used yet
  let deferred = null;
  let firstIntent = null;
  if (!dryRun && (ask || before.length)) {
    firstIntent = swapIntent(sized, before.map((r) => r.code), { skipCheck });
    if (!approve) {
      if (!(ask && policy?.trade_warnings === "auto")) throw await needsApproval(firstIntent, before, sized.confirm, policy);
      // An owner who approves every trade and wants no extra questions about flagged ones is asked once: quoted first, so the one
      // approval names everything the quote shows. It still fits only those findings in those bands: a worse quote is a new question.
      const quoted = await prepareSwap(req, { ...deps, sized });
      throw await needsApproval(swapIntent(sized, quoted.confirm.map((r) => r.code), { skipCheck, findings: quoted.findings }), quoted.confirm, quoted.findings, policy);
    }
    try {
      await consumeApproval(approve, firstIntent);
      codeFree = false;
    } catch (err) {
      // The code may be one given for the quote-time intent (reasons only the quote showed): look again after the quote.
      if (!/different intent/.test(err.message)) throw approvalStop(err);
      deferred = err;
    }
  }
  const prepared = await prepareSwap(req, { ...deps, sized });
  const added = prepared.confirm.filter((r) => !before.some((b) => b.code === r.code));
  if (!dryRun && added.length) {
    const intent = swapIntent(sized, prepared.confirm.map((r) => r.code), { skipCheck, findings: prepared.findings });
    if (!codeFree) throw await needsApproval(intent, prepared.confirm, prepared.findings, policy);
    try {
      await consumeApproval(approve, intent);
    } catch (err) {
      // The code was for what the owner saw before (another band: a worse price impact, a bigger loss).
      // Nothing is signed; the owner is asked again, with the figures this quote shows.
      if (!/different intent/.test(err.message)) throw approvalStop(err);
      throw await needsApproval(intent, prepared.confirm, prepared.findings, policy);
    }
  } else if (deferred) {
    // The code was given for reasons this quote no longer shows (the price impact improved, or went away), and the owner's approval
    // is still due for the trade as it stands now: ask again, cleanly, instead of failing on "different intent".
    throw await needsApproval(firstIntent, before, prepared.findings, policy);
  }
  return { sized, prepared, confirm: prepared.confirm };
}

// ---------------------------------------------------------------- display

/** The lines a swap is shown to the owner in (server text is cleaned by the caller). */
export function swapLines(d) {
  const lines = [];
  const chainName = labelOf(d.chain);
  lines.push(`${chainName} swap via ${d.venue}: sell ${d.sell.amount} ${d.sell.asset} for about ${d.buy.quoted} ${d.buy.asset} (at least ${d.buy.minimum}, slippage ${d.buy.slippage_bps} bps)`);
  if (d.slippage) {
    const why = { owner: "set by the owner for this trade", owner_cap: `the owner's cap, below the ${d.slippage.default_bps} bps this trade would otherwise get, so it may not go through; the owner can raise it`, default: d.slippage.includes_transfer_fee_bps ? `picked for this trade: ${DEFAULT_SLIPPAGE_BPS.token} bps for a token plus ${d.long_tail?.sold ? `the ${d.slippage.includes_transfer_fee_bps} bps these tokens take on a transfer` : `its ${d.slippage.includes_transfer_fee_bps} bps transfer fee`}` : d.long_tail ? `picked for this trade: ${DEFAULT_SLIPPAGE_BPS.token} bps because a token is involved` : `picked for this trade: ${DEFAULT_SLIPPAGE_BPS.majors} bps between major assets` }[d.slippage.source];
    lines.push(`Slippage used: ${d.slippage.bps} bps (${why ?? d.slippage.source}). Add --slippage-bps <n> to choose another (1 to ${MAX_SLIPPAGE_BPS}).`);
  }
  if (d.long_tail) {
    const line = (role, t) => lines.push(`Token: ${role} ${t.asset} (${t.address}${t.decimals !== undefined ? `, ${t.decimals} decimals, ${t.program ?? "ERC-20"}` : ""}), read from the chain just now.`);
    if (d.long_tail.sold) line("selling", d.long_tail.sold);
    line(d.long_tail.role === "buying" ? "buying" : "selling", d.long_tail);
  }
  if (d.buy.minimum_in_transaction) lines.push(`The transaction itself refuses to pay less than ${d.buy.minimum_in_transaction} ${d.buy.asset} (written into it and checked by the kit).`);
  if (d.oracle?.other) lines.push(`Independent prices: ${d.oracle.source} says ${d.oracle.asset} is $${d.oracle.usd} (${d.oracle.age_s}s old) and ${d.oracle.other.source} says ${d.oracle.other.asset} is $${d.oracle.other.usd} (${d.oracle.other.age_s}s old); the quote is ${d.oracle.deviation_pct}% from them.`);
  else if (d.oracle && !d.oracle.used_for && d.oracle.deviation_pct === null) lines.push(`Independent price: ${d.oracle.source} says ${d.oracle.asset} is $${d.oracle.usd} (${d.oracle.age_s}s old). There is none for the other side right now, so the quote is not checked against one.`);
  else if (d.oracle && !d.oracle.used_for) lines.push(`Independent price: ${d.oracle.source} says $${d.oracle.usd} (${d.oracle.age_s}s old); the quote is ${d.oracle.deviation_pct}% from it.`);
  else if (d.oracle) lines.push(`Independent price of the ${d.oracle.asset} leg: ${d.oracle.source} says $${d.oracle.usd} (${d.oracle.age_s}s old). There is no independent price for the token, so the quote is not checked against one.`);
  else if (d.long_tail?.sold) lines.push("There is no independent price for either token, so the quote is not checked against one.");
  else if (d.long_tail) lines.push("There is no independent price for the token, so the quote is not checked against one; the size below comes from the quote.");
  else if (d.stable_peg) lines.push(`Two stablecoins have no oracle: the quote is compared with one for one, and sits ${d.stable_peg.deviation_pct ?? "an unknown "}% from it (flagged above ${d.stable_peg.tolerance_pct}%).`);
  else lines.push("There is no independent price for this pair right now, so the quote is not checked against one.");
  if (d.market) {
    const m = d.market;
    if (typeof m.price_impact_bps === "number") lines.push(`Price impact: Jupiter estimates ${m.price_impact_bps / 100}%${m.route_hops ? ` across ${m.route_hops} hop${m.route_hops === 1 ? "" : "s"}` : ""}. Shown for you to weigh.`);
    if (typeof m.value_gap_pct === "number") lines.push(`Value gap: the route values what you give at $${m.amount_in_usd} and what you get at $${m.amount_out_usd}, ${m.value_gap_pct}% apart (this includes pool fees, Sato Hub's fee and gas; it is not a pure price impact).`);
    if (typeof m.price_impact_pct === "number") lines.push(`Price impact reported by the route: ${m.price_impact_pct}%.`);
  }
  // Sato Hub's gate on the swap, when it did not come back `go`: said plainly, with the part and rule it names. A `caution` is common
  // on swaps (the venue rule, a token lane that never answers `go`): shown for the owner to weigh, never a refusal; only `no` stops.
  if (d.sato_hub_gate && (d.sato_hub_gate.verdict === "caution" || d.sato_hub_gate.verdict === "no")) {
    const where = gateTargetsText(d.sato_hub_gate);
    lines.push(`Sato Hub's gate on this swap says ${d.sato_hub_gate.verdict}${where ? ` (${where})` : ""}. Evidence about the swap's venue and tokens, shown for you to weigh; a caution is common on swaps and never stops one, and with the owner's check gate on only a "no" does.`);
  }
  if (d.independent_quote?.compared) {
    const q = d.independent_quote;
    lines.push(`Independent quote: KyberSwap's public quote, read by the kit before Sato Hub was asked, pays ${q.public_out} ${q.asset}; Sato Hub's quote is ${q.sato_hub_out} after its fee (${q.sato_hub_out_before_fee} before it)${q.hub_below_public_bps > 0 ? `, ${q.hub_below_public_bps / 100}% below the public one (the kit asks the owner above ${q.allowed_bps / 100}%)` : ", not below the public one"}.`);
  } else if (d.independent_quote) lines.push(`Note: ${d.independent_quote.note}.`);
  // With no result to show (`problem`), the warning below says what happened.
  if (d.sell_back && !d.sell_back.problem) lines.push(`Sell-back test (simulated only, nothing sent): buying and selling straight back returns ${d.sell_back.returned} ${d.sell_back.asset} for ${d.sell_back.asset === d.sell.asset ? d.sell.amount : "the amount sold"}, a loss of ${d.sell_back.loss_bps / 100}% (slippage and fees explain up to ${d.sell_back.allowed_loss_bps / 100}%).`);
  // The stablecoin and the volatile coin are this swap's own (USDC and "ETH or SOL" on Base and Solana, as in v0.3).
  const legacy = d.chain === DEFAULT_EVM_CHAIN || d.chain === "solana" || !isKnownChain(d.chain);
  const basis = {
    usdc_amount: `the ${d.sell.asset} amount`,
    oracle: `the ${priceName()} of what you sell`,
    usdc_received: `the ${d.buy.asset} the quote returns for the token`,
    oracle_on_received: `the ${priceName()} of the ${!["ETH", "WETH", "SOL"].includes(d.buy.asset) && legacy ? d.buy.asset : legacy ? "ETH or SOL" : d.oracle?.asset ?? getChain(d.chain).native.symbol} the quote returns`,
  }[d.usd_basis];
  if (typeof d.usd_held_to_limits === "number") lines.push(`Held to your limits as $${d.usd_held_to_limits}${basis ? ` (from ${basis})` : ""}.`);
  else lines.push("Dollar value: not known. Nothing is counted for this swap against limits in dollars.");
  if (d.gas_estimate) lines.push(gasLine(d.gas_estimate, d.chain));
  // The fee may land in a token only when there is no major to take it in.
  const inToken = d.sato_fee.asset && [d.long_tail?.asset, d.long_tail?.sold?.asset].includes(d.sato_fee.asset);
  if (!d.sato_fee.bps) lines.push(`Sato Hub fee: none on this swap. ${d.sato_fee.disclosure ?? ""}`.trim());
  else lines.push(`Sato Hub fee: ${feeText(d.sato_fee.bps, d.sato_fee.tier, d.chain)}${d.sato_fee.asset ? `, taken in ${d.sato_fee.asset}` : ""}${inToken ? "" : ", never in the token"}. ${d.sato_fee.disclosure ?? ""}${referralFeeSentence(d.referral)}`.trim());
  // A referrer was sent but Sato Hub's signed answer does not name it: a warning for the owner, never a block.
  if (d.referral && !d.referral.recorded) lines.push(`Note: ${d.referral.warning}`);
  if (d.approval?.zero_first) lines.push(`Approval first, in two transactions: ${d.approval.token} only changes an approval from 0, and ${d.approval.open_allowance} ${d.approval.token} is still approved to the pinned router ${d.approval.spender}. It is set to 0, then to exactly ${d.approval.amount} ${d.approval.token} (never unlimited).`);
  else if (d.approval) lines.push(`Approval first: exactly ${d.approval.amount} ${d.approval.token} to the pinned router ${d.approval.spender} (never unlimited).`);
  if (Array.isArray(d.disclosure)) lines.push(...d.disclosure);
  for (const n of d.notes ?? []) lines.push(n);
  lines.push(`The kit's own simulation passed: ${JSON.stringify(d.simulation)}`);
  lines.push(...warningLines(d.warnings));
  if (d.confirm_reasons?.length) lines.push(`Needs the owner's approval before it is signed, because: ${d.confirm_reasons.map((r) => r.text).join("; ")}.`);
  // Sato Hub's signed notice that a newer kit is needed (information only; read after the signature was verified).
  const update = kitUpdateLine(d.kit_update);
  if (update) lines.push(update);
  return lines;
}

// ---------------------------------------------------------------- the token card

/**
 * What is at an address, a mint or a link: Sato Hub's resolver for the name, price and liquidity, then the chain for decimals,
 * program and authorities (the chain wins where they differ), then Sato Hub's token check. Read-only: no wallet, no policy.
 * deps: resolveHub, resolveBaseToken, resolveSolanaToken, runCheck, baseDeps, solDeps.
 */
export async function describeToken(input, { chain, evmChain: evmHint } = {}, deps = {}) {
  const raw = String(input ?? "").trim();
  if (!raw) throw new Error("token needs an address, a mint or a link");
  if (chain !== undefined && !isKnownChain(chain)) throw new Error(`--chain must be ${orList(chainKeys())}`);
  const link = looksLikeLink(raw);
  // Ask Sato Hub about the chain the card will be read on: `--chain`, else for a 0x address the bot's own EVM chain. Without it Sato
  // Hub assumes Base, and a BNB Chain bot's card lost its name, price and liquidity (live test, 2026-10-15).
  const askChain = chain ?? (isEvmAddress(raw) && isEvm(evmHint) ? evmHint : undefined);
  const hubRes = await (deps.resolveHub ?? resolveTokenViaHub)(raw, { chain: askChain, ...(deps.verifySignature ? { verifySignature: deps.verifySignature } : {}) });
  // A link decides WHICH address the card shows, and the owner trades the card's address: the same rule as swap, an
  // answer that cannot be shown to come from Sato Hub is not followed.
  if (link && hubRes.ok && hubRes.signature?.ok !== true) {
    throw refuse("resolver_unsigned", `Sato Hub's answer for this link could not be shown to be signed by Sato Hub (${clean(hubRes.signature?.error ?? "no signature", 160)}); send the contract address instead`);
  }
  let hub = hubRes.ok ? hubRes.token : null;
  if (link && !hub) {
    throw new Error(
      hubRes.reason === "not_resolved"
        ? `Sato Hub could not resolve this link (${clean(hubRes.error, 200)}); send the contract address instead`
        : "Sato Hub could not resolve this link right now; send the contract address instead",
    );
  }
  // A 0x address is on whichever EVM chain `--chain` names, else the bot's own EVM chain (`evmChain`, which the CLI works out from the
  // owner's policy), else the default EVM chain (Base).
  const guessed = isEvmAddress(raw) ? (isEvm(chain) ? chain : isEvm(evmHint) ? evmHint : DEFAULT_EVM_CHAIN) : isSolanaMint(raw) ? "solana" : null;
  const where = link ? hub.chain : guessed ?? chain ?? (hub ? hub.chain : null);
  if (!where) throw new Error("token needs a 0x contract address (Base), a Solana mint or a link; for USDC, ETH or SOL by name, add --chain");
  if (chain && chain !== where) throw new Error(`that is a ${where} address, but --chain is ${chain}`);
  const address = link ? hub.address : raw;
  const notes = [];
  if (!hubRes.ok) notes.push(`Sato Hub's token resolver gave no answer (${clean(hubRes.error ?? hubRes.reason, 160)}); this card is read from the chain only, without a price or liquidity.`);
  if (hubRes.ok && !hubRes.signature?.ok) notes.push("Sato Hub's resolver answer could not be shown to be signed by Sato Hub, so its name, price and liquidity are shown as a hint only.");
  if (hub && hub.chain !== where) {
    notes.push(`Sato Hub placed this on ${hub.chain}; the address is a ${where} address. The chain read below is for ${where}, and Sato Hub's name, price and liquidity are left out.`);
    hub = null;
  }

  // The chain, always (decimals, program, authorities, extensions). Refusals to read (no contract, not a mint) come through as Refused.
  let info;
  const onEvm = isEvm(where);
  if (onEvm) info = await (deps.resolveBaseToken ?? evm.resolveBaseToken)(address, { getClient: () => baseReader(where), ...evmDeps(deps, where) });
  else info = await (deps.resolveSolanaToken ?? sol.resolveSolanaToken)(address, deps.solDeps ?? {});
  const disagreements = compareHubWithChain(where, hub, info);

  // The check is about the token the chain read, by the address the chain gave back (never a link, never a symbol).
  const checked = onEvm ? info.address : info.mint;
  const check = await (deps.runCheck ?? runCheck)({ token: checked, chain: getChain(where).hubName }, "token");
  const src = (field) => hub?.sources?.find((s) => s.field === field) ?? null;
  const pool = hub?.main_pool ?? null;
  const card = {
    chain: where,
    address: onEvm ? info.address : info.mint,
    name: onEvm ? info.name ?? hub?.name ?? null : hub?.name ?? null,
    symbol: onEvm ? info.symbol : hub?.symbol ?? info.major ?? null,
    name_source: onEvm ? (info.name ? "the contract" : hub?.name ? "Sato Hub" : null) : hub?.name ? "Sato Hub" : null,
    decimals: info.decimals,
    program: onEvm ? "ERC-20" : info.program_name,
    major: onEvm ? (info.major ? info.symbol : null) : info.major ?? null,
    price: hub && typeof hub.price_usd === "number" ? { usd: hub.price_usd, source: src("price_usd")?.source ?? "Sato Hub", as_of: src("price_usd")?.as_of ?? hub.checked_at ?? null } : null,
    liquidity: hub && typeof hub.liquidity_usd === "number" ? { usd: hub.liquidity_usd, main_pool: pool, source: src("liquidity_usd")?.source ?? "Sato Hub", as_of: src("liquidity_usd")?.as_of ?? hub.checked_at ?? null } : null,
    sato_hub_resolver: hubRes.ok ? { used: true, signature_checked: hubRes.signature?.ok === true, resolved_from: hub?.resolved_from ?? null, gaps: hub?.gaps ?? [], checked_at: hub?.checked_at ?? null } : { used: false, reason: hubRes.reason, error: hubRes.error ?? null },
    solana:
      where === "solana" && !info.major
        ? {
            mint_authority: info.mint_authority,
            freeze_authority: info.freeze_authority,
            supply: info.supply,
            extensions: info.extensions,
            transfer_fee_bps: info.transfer_fee?.bps ?? null,
            confirm: info.confirm ?? [],
            refused: (info.refusals ?? []).map((r) => r.message),
            notes: info.notes,
          }
        : null,
    disagreements,
    notes,
    sato_hub_check: check.unavailable
      ? { available: false, reason: check.reason ?? null, text: check.text }
      : { available: true, verdict: check.verdict, rule: check.rule, checked_at: check.checked_at, text: check.text },
  };
  // A name and a symbol are whatever the creator wrote. Every token other than a major is shown with its short address, and a
  // symbol or name with characters outside plain ASCII (homoglyphs, direction marks) is flagged.
  const shortAddr = onEvm ? shortBaseAddress(card.address) : shortMint(card.address);
  card.label = card.major ? card.symbol : card.symbol ? `${clean(card.symbol, 30)} ${shortAddr}` : shortAddr;
  card.symbol_non_ascii = !card.major && /[^\x20-\x7E]/.test(`${card.symbol ?? ""}${card.name ?? ""}`);
  if (card.symbol_non_ascii) card.notes.push("The name or symbol contains characters outside plain ASCII (look-alike letters or direction marks), which can make a token pass for another one. Go by the address.");
  return card;
}

/** The card as plain lines. Names, symbols and Sato Hub's text are untrusted: cleaned, one line each. */
export function renderTokenCard(card) {
  const c = (v, max = 200) => clean(v, max);
  const lines = [];
  lines.push(`${card.name ? `${c(card.name, 60)} ` : ""}${card.label ? `(${c(card.label, 60)}) ` : ""}on ${labelOf(card.chain)}${card.name_source ? ` (name per ${card.name_source}; it is whatever the creator wrote)` : ""}`.trim());
  lines.push(`Address:  ${card.address}`);
  lines.push(`Decimals: ${card.decimals} (read from the chain)`);
  lines.push(`Program:  ${card.program} (read from the chain)`);
  const date = (iso) => (iso ? String(iso).replace(/\.\d+Z$/, "Z") : "an unknown time");
  lines.push(card.price ? `Price:    $${card.price.usd} (${c(card.price.source, 80)}, ${date(card.price.as_of)}; one pool's listing, not a quote)` : "Price:    unknown");
  if (card.liquidity) {
    const p = card.liquidity.main_pool;
    lines.push(`Liquidity: $${card.liquidity.usd} listed in the main pool${p ? ` (${c(p.venue, 40)}${p.address ? ` ${c(p.address, 60)}` : ""}${p.quote_token?.symbol ? `, against ${c(p.quote_token.symbol, 20)}` : ""})` : ""} (${c(card.liquidity.source, 80)}, ${date(card.liquidity.as_of)}; that pool only)`);
  } else lines.push("Liquidity: unknown");
  const s = card.solana;
  if (s) {
    lines.push(`Mint authority:   ${s.mint_authority ? `set, to ${s.mint_authority}: it can create more of this token` : "none (no more can be created)"}`);
    lines.push(`Freeze authority: ${s.freeze_authority ? `set, to ${s.freeze_authority}: it can freeze this wallet's account for the token, and a frozen account cannot sell` : "none"}`);
    lines.push(`Token-2022 extensions: ${s.extensions.length ? s.extensions.join(", ") : "none"}`);
    if (s.transfer_fee_bps) lines.push(`Transfer fee: ${s.transfer_fee_bps / 100}% on every transfer of this token.`);
    for (const x of s.confirm) lines.push(`Flagged on every trade: ${x.code ? "" : `${x.extension}: `}${x.why}.`);
    for (const m of s.refused) lines.push(`Not tradable by this kit: ${c(m, 300)}`);
  }
  for (const d of card.disagreements) lines.push(`Note: ${d}`);
  for (const n of card.notes) lines.push(`Note: ${c(n, 300)}`);
  const k = card.sato_hub_check;
  lines.push("");
  lines.push(k.available ? `Sato Hub's token check (dated evidence${k.checked_at ? `, ${date(k.checked_at)}` : ""}; not a verdict on anyone):` : "Sato Hub's token check did not run:");
  lines.push(cleanBody(k.text ?? ""));
  return lines;
}
