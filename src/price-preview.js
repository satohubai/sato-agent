// `sato-agent price`: what a swap on Base would give, as an estimate, for someone with no wallet.
//
// One GET to Sato Hub (/api/swap/preview, its swap-preview/v1 answer). It is NOT the swap path:
//   - it reads nothing in this agent's folder (no wallet, settings, limits, approvals, ledger or last-swap note) and writes
//     nothing, so it works before `init` and leaves no folder behind;
//   - it sends the chain, the two tokens and the amount, and nothing else: no wallet address, no referral name, no note about
//     an earlier swap. src/satohub.js callTool takes and clears that note, so this never goes through it;
//   - nothing in the answer can be signed, and an answer that says otherwise is refused.
//
// The answer is held to the same signature check as a swap answer (src/hub-signature.js, two minutes), and must be about the
// chain, tokens and amount that were asked. Until both hold, none of its content is shown.
//
// `previewPrice` never throws: every ending comes back as { exit, lines, json }, so the command never reaches the CLI's shared
// error handler, which reads the settings and the wallet's addresses.
//
// Units are exact (BigInt, src/amount.js). A token's decimals come from the kit's own list (src/chains.js) or from the person
// asking, never from a guess.

import { getAddress, isAddress } from "viem";
import { NATIVE_PLACEHOLDER, chainKeys, explorerAddress, getChain, isKnownChain, labelOf, majorSymbols, majorTokens, orList, otherStableByAddress, otherStablesOf, wrappedBtcById, wrappedBtcByName, wrappedBtcNameRefusal } from "./chains.js";
import { stableUnits, unitsToText } from "./amount.js";
import { HubSignatureError, verifyHubSignature } from "./hub-signature.js";
import { MCP_URL } from "./satohub.js";
import { clean } from "./text.js";
import { userAgent } from "./version.js";

export const PREVIEW_PATH = "/api/swap/preview";
/** The one chain Sato Hub previews. */
export const PREVIEW_CHAIN = "base";
export const PRICE_USAGE = "price --from <symbol|0xToken> --to <symbol|0xToken> --amount <n> [--chain base] [--from-decimals <n>] [--to-decimals <n>]";

const HTTP_TIMEOUT_MS = 30_000; // as the kit's other calls to Sato Hub
const ANSWER_MAX_AGE_MS = 120_000; // a signed swap answer's limit (src/swap/evm.js MAX_AGE_MS)
const CLOCK_SKEW_MS = 30_000; // as src/hub-signature.js
const MAX_DECIMALS = 36; // as src/swap/evm.js
const ZERO_ADDRESS = /^0x0{40}$/i;

const NOTHING = "Nothing was signed or sent.";
const NOT_STATED = "not stated";
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
/** Outside text as one line that ends like a sentence. */
const sentence = (value, max = 400) => {
  const s = typeof value === "string" ? clean(value, max) : "";
  return s && !/[.!?…]$/.test(s) ? `${s}.` : s;
};

/** Something wrong with what was typed. Nothing has been requested yet. */
class AskError extends Error {
  constructor(message, needed = []) {
    super(message);
    this.needed = needed;
  }
}

/** An ending with no price. `exit`: 1 no price, 2 something is needed from the person asking, 3 the answer was refused. */
function noPrice(exit, reason, message, extra = {}) {
  const { needed, retry_after_seconds, ...rest } = extra;
  const wait = retry_after_seconds === undefined ? "" : retry_after_seconds === null ? " When to ask again is not stated." : ` Ask again in ${retry_after_seconds} s.`;
  const text = `${message}${wait}`;
  const lines = reason === "input_needed" ? [`usage: ${text}`] : exit === 3 ? [`REFUSED ${reason}: ${text}`, `No price is shown. ${NOTHING}`] : [`No price: ${text}`, NOTHING];
  return {
    exit,
    lines,
    json: {
      status: "no_price",
      reason,
      message: text,
      estimated_out: null,
      signed: false,
      sent: false,
      ...(needed?.length ? { needed } : {}),
      ...(retry_after_seconds === undefined ? {} : { retry_after_seconds }),
      ...rest,
      ...(exit === 3 ? { refused: [{ rule: reason, limit: null, observed: null, message: text }] } : {}),
    },
  };
}

/** `--from-decimals` / `--to-decimals`: a whole number the kit can count with, or null when it was not given. */
function decimalsFlag(value, flag) {
  if (value === undefined) return null;
  const n = /^\d{1,2}$/.test(String(value).trim()) ? Number(value) : NaN;
  if (!Number.isInteger(n) || n > MAX_DECIMALS) throw new AskError(`${flag} must be a whole number from 0 to ${MAX_DECIMALS}`, [flag]);
  return n;
}

/** A token from the kit's own list for Base, or a 0x contract address with the decimals the person asking gave. No network. */
function readToken(input, flag, decimalsValue) {
  const label = labelOf(PREVIEW_CHAIN);
  const raw = String(input ?? "").trim();
  const decimalsName = `${flag}-decimals`;
  const given = decimalsFlag(decimalsValue, decimalsName);
  const symbol = raw.toUpperCase();
  const majors = majorTokens(PREVIEW_CHAIN);
  const btc = wrappedBtcByName(PREVIEW_CHAIN, raw);
  if (btc && !btc.pin) throw new AskError(wrappedBtcNameRefusal(PREVIEW_CHAIN, btc), [flag]);
  const address = isAddress(raw, { strict: false });
  const pin =
    (Object.hasOwn(majors, symbol) ? majors[symbol] : null) ??
    btc?.pin ??
    otherStablesOf(PREVIEW_CHAIN).find((s) => s.symbol.toUpperCase() === symbol) ??
    (address ? (Object.values(majors).find((t) => same(t.address, raw)) ?? wrappedBtcById(PREVIEW_CHAIN, raw) ?? otherStableByAddress(PREVIEW_CHAIN, raw)) : null);
  if (!pin && !address) {
    throw new AskError(`${flag} "${clean(raw, 80)}" is not ${orList(majorSymbols(PREVIEW_CHAIN))} or another token the kit knows by name on ${label}. Many tokens can share a name, so it is not guessed: give the token's 0x contract address`, [flag]);
  }
  if (address && !isAddress(raw)) throw new AskError(`${flag} "${raw}" is not a valid address: its capital letters do not match the checksum (a typo?)`, [flag]);
  if (address && ZERO_ADDRESS.test(raw)) throw new AskError(`${flag}: the zero address is not a token`, [flag]);
  if (pin) {
    if (given !== null && given !== pin.decimals) throw new AskError(`${pin.symbol} on ${label} has ${pin.decimals} decimals, not ${given}; leave ${decimalsName} out`, [decimalsName]);
    return { symbol: pin.symbol, address: pin.address, decimals: pin.decimals, decimals_from: "kit" };
  }
  const at = getAddress(raw);
  if (given === null) {
    throw new AskError(`the kit does not know how many decimals the token at ${at} has, so an amount of it cannot be counted. Add ${decimalsName} <n>. The token's page on the explorer shows it: ${explorerAddress(PREVIEW_CHAIN, at)}`, [decimalsName]);
  }
  return { symbol: null, address: at, decimals: given, decimals_from: "you" };
}

/** What is being asked, from the command's flags. Throws AskError; nothing is requested here. */
function readAsk({ from, to, amount, fromDecimals, toDecimals, words = [] }) {
  if (words.length) throw new AskError(`${PRICE_USAGE} (it takes flags only, not "${clean(words.join(" "), 80)}")`);
  const needed = [["--from", from], ["--to", to], ["--amount", amount]].filter(([, v]) => v === undefined || !String(v).trim()).map(([k]) => k);
  if (needed.length) throw new AskError(`${PRICE_USAGE} (still needed: ${needed.join(", ")})`, needed);
  const sell = readToken(from, "--from", fromDecimals);
  const buy = readToken(to, "--to", toDecimals);
  if (same(sell.address, buy.address)) throw new AskError("--from and --to are the same token, so there is nothing to price", ["--to"]);
  const typed = String(amount).trim();
  if (typed.toLowerCase() === "all") throw new AskError("--amount all needs a wallet's balance, and this command reads no wallet: give a number", ["--amount"]);
  let units;
  try {
    units = stableUnits(typed, sell.decimals, sell.symbol ?? "token");
  } catch (err) {
    throw new AskError(clean(err.message, 300), ["--amount"]);
  }
  return { chain: PREVIEW_CHAIN, sell, buy, units: units.toString() };
}

/** Seconds from a Retry-After header (a number, or a date), or null when there is none that can be read. */
function retryAfter(res, now) {
  const raw = (res.headers.get("retry-after") ?? "").trim();
  if (/^\d{1,9}$/.test(raw)) return Number(raw);
  const at = /[a-z]/i.test(raw) ? Date.parse(raw) : NaN;
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - now) / 1000)) : null;
}

/** Every way the answer is not about what was asked, in plain words. Empty when it is. */
function mismatches(body, ask) {
  const out = [];
  const say = (v) => (typeof v === "string" ? clean(v, 80) : NOT_STATED);
  if (body.kind !== "research_preview" || body.signable !== false) out.push("it is not marked as a price preview that cannot be signed");
  if (!same(body.chain, getChain(ask.chain).hubName)) out.push(`chain ${say(body.chain)}, not ${labelOf(ask.chain)}`);
  if (!same(body.asset_in?.address, ask.sell.address)) out.push(`token sold ${say(body.asset_in?.address)}, not ${ask.sell.address}`);
  if (!same(body.asset_out?.address, ask.buy.address)) out.push(`token bought ${say(body.asset_out?.address)}, not ${ask.buy.address}`);
  if (body.amount_in !== ask.units) out.push(`amount ${say(body.amount_in)}, not ${ask.units} base units`);
  for (const [asset, token] of [[body.asset_in, ask.sell], [body.asset_out, ask.buy]]) {
    const d = asset?.decimals;
    if (d !== null && d !== undefined && d !== token.decimals) out.push(`${token.symbol ?? token.address} with ${clean(d, 20)} decimals, not ${token.decimals}${token.decimals_from === "you" ? " as you gave" : ""}`);
  }
  return out;
}

const isBps = (v) => Number.isInteger(v) && v > 0 && v <= 10_000;
/** 15 → "0.15%", exactly. */
const percent = (bps) => `${unitsToText(BigInt(bps), 2)}%`;

/** The Sato Hub fee as the answer states it. Anything absent or unreadable is "not stated", never zero. */
function readFee(fee, ask) {
  const none = { state: "not_stated", bps: null, percent: null, token: null, included_in_estimate: null };
  if (fee?.state === "sent" && isBps(fee.bps)) {
    const leg = [ask.sell, ask.buy].find((t) => same(fee.token?.address, t.address)) ?? null;
    const included = fee.included_in_expected_out === true ? true : null;
    const where = leg ? `taken in ${leg.symbol ?? leg.address}` : `the token it is taken in is ${NOT_STATED}`;
    return {
      view: { state: "stated", bps: fee.bps, percent: percent(fee.bps), token: leg ? (leg.symbol ?? leg.address) : null, included_in_estimate: included },
      text: `${percent(fee.bps)} (${fee.bps} bps), ${where}; ${included ? "the estimate already has it taken out" : `whether the estimate already has it taken out is ${NOT_STATED}`}`,
    };
  }
  if (fee?.state === "none_sent") {
    const scheduled = isBps(fee.scheduled?.bps) ? fee.scheduled.bps : null;
    return {
      view: { ...none, state: "none_on_this_quote", ...(scheduled ? { scheduled_bps: scheduled, scheduled_percent: percent(scheduled) } : {}) },
      text: `Sato Hub says this quote carried none, so there is no rate to show; a real swap's quote can carry ${scheduled ? `the scheduled ${percent(scheduled)} (${scheduled} bps)` : "one"}`,
    };
  }
  return { view: none, text: NOT_STATED };
}

/** How old the quote is by this computer's clock, held to the answer's own stale-after figure. Unknown stays null. */
function readAge(freshness, now) {
  const at = typeof freshness?.quoted_at === "string" ? Date.parse(freshness.quoted_at) : NaN;
  const after = Number.isFinite(freshness?.stale_after_seconds) && freshness.stale_after_seconds > 0 ? freshness.stale_after_seconds : null;
  const known = Number.isFinite(at) && at - now <= CLOCK_SKEW_MS;
  const ms = known ? Math.max(0, now - at) : null;
  const age = known ? Math.floor(ms / 1000) : null;
  const stale = known && after !== null ? ms >= after * 1000 : null;
  const limit = after === null ? `when it goes stale is ${NOT_STATED}` : `treat it as old after ${after} s`;
  return {
    view: { quoted_at: known ? new Date(at).toISOString() : null, age_seconds: age, stale_after_seconds: after, stale },
    text: known ? `asked ${age} s ago; ${stale ? `OLD: past its ${after} s limit, so ask again for a current one` : limit}` : `age ${NOT_STATED}; ${limit}`,
  };
}

const named = (t) => t.symbol ?? t.address;
const tokenLine = (t) => `${t.symbol ? `${t.symbol} ` : ""}${same(t.address, NATIVE_PLACEHOLDER) ? "(the chain's own coin)" : t.address} · ${t.decimals} decimals${t.decimals_from === "you" ? " (the number you gave; the kit did not check it)" : ""}`;

/** The card for a verified, matching `preview` answer; null when its estimated amount cannot be read. */
function priceCard(body, ask, signature, now) {
  const units = body.expected_out;
  if (typeof units !== "string" || !/^\d{1,78}$/.test(units) || BigInt(units) === 0n) return null;
  const { sell, buy } = ask;
  const amountIn = unitsToText(ask.units, sell.decimals);
  const out = unitsToText(units, buy.decimals);
  const source = typeof body.venue === "string" && body.venue.trim() ? clean(body.venue, 60) : null;
  const fee = readFee(body.sato_fee, ask);
  const age = readAge(body.freshness, now);
  const notice = `This is an estimate. ${NOTHING} A real swap gets a new quote, and its amount can differ.`;
  const token = (t) => ({ symbol: t.symbol, address: t.address, decimals: t.decimals, decimals_from: t.decimals_from });
  return {
    exit: 0,
    lines: [
      `Price estimate on ${labelOf(ask.chain)}: ${amountIn} ${named(sell)} -> about ${out} ${named(buy)}`,
      `  Selling: ${tokenLine(sell)}`,
      `  Buying:  ${tokenLine(buy)}`,
      `  Source:  ${source ?? NOT_STATED}${source ? " (through Sato Hub)" : ""}`,
      `  Sato Hub fee: ${fee.text}`,
      `  Quote:   ${age.text}`,
      notice,
    ],
    json: {
      status: "preview",
      estimate: true,
      signed: false,
      sent: false,
      chain: ask.chain,
      from: token(sell),
      to: token(buy),
      amount_in: amountIn,
      amount_in_units: ask.units,
      estimated_out: out,
      estimated_out_units: units,
      source,
      sato_fee: fee.view,
      quote: age.view,
      hub_signature: { kid: signature.kid, signed_at: signature.signed_at },
      note: notice,
    },
  };
}

/**
 * Ask Sato Hub once what a swap on Base would give, and say what came back. Never throws, never retries.
 * Returns { exit, lines, json }.
 *
 * input: { from, to, amount, chain, fromDecimals, toDecimals } as typed, and `words`: anything typed without a flag.
 * deps (tests): fetchImpl, origin, timeoutMs, now (a function), jwks + pinned (src/hub-signature.js).
 */
export async function previewPrice(input, deps = {}) {
  try {
    return await run(input, deps);
  } catch (err) {
    if (err instanceof AskError) return noPrice(2, "input_needed", err.message, { needed: err.needed });
    return noPrice(1, "error", `something went wrong here (${clean(err?.message ?? err, 300)}).`);
  }
}

async function run(input, deps) {
  const clock = deps.now ?? Date.now;
  const fetchImpl = deps.fetchImpl ?? fetch;
  // The chain first: nothing else about the request matters on a chain that has no previews.
  const chain = input.chain === undefined ? PREVIEW_CHAIN : String(input.chain).trim().toLowerCase();
  if (chain !== PREVIEW_CHAIN) {
    if (!isKnownChain(chain)) throw new AskError(`--chain must be ${PREVIEW_CHAIN} for a price preview ("${clean(input.chain, 40)}" is not one of the kit's chains: ${orList(chainKeys())})`, ["--chain"]);
    return noPrice(2, "chain_not_supported", `price previews are not supported on ${labelOf(chain)} yet, only on ${labelOf(PREVIEW_CHAIN)}. Sato Hub was not asked.`, { needed: ["--chain"] });
  }
  const ask = readAsk(input);

  const query = new URLSearchParams({ chain: ask.chain, token_in: ask.sell.address, token_out: ask.buy.address, amount: ask.units });
  const timeoutMs = deps.timeoutMs ?? HTTP_TIMEOUT_MS;
  let res;
  let text;
  try {
    res = await fetchImpl(`${deps.origin ?? new URL(MCP_URL).origin}${PREVIEW_PATH}?${query}`, {
      method: "GET",
      headers: { accept: "application/json", "user-agent": userAgent() },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await res.text();
  } catch (err) {
    if (err?.name === "TimeoutError" || err?.name === "AbortError") return noPrice(1, "timeout", `Sato Hub did not answer within ${timeoutMs / 1000} s. It was asked once.`);
    return noPrice(1, "unreachable", `Sato Hub could not be reached (${clean(err?.message ?? err, 200)}). It was asked once.`);
  }

  if (res.status === 404) return noPrice(1, "not_offered", "this Sato Hub does not offer price previews yet.");
  if (res.status === 429) return noPrice(1, "rate_limited", "Sato Hub is limiting how often it can be asked from here.", { retry_after_seconds: retryAfter(res, clock()) });
  if (res.status !== 200 && res.status !== 503) return noPrice(1, "http_error", `Sato Hub answered HTTP ${res.status}.`);

  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* handled below, by status */
  }
  const down = (why) => {
    const wait = retryAfter(res, clock());
    return noPrice(1, "hub_unavailable", why, wait === null ? {} : { retry_after_seconds: wait });
  };
  const readable = body !== null && typeof body === "object" && !Array.isArray(body);
  if (!readable) return res.status === 503 ? down("Sato Hub cannot price this right now (HTTP 503).") : noPrice(1, "unreadable_answer", "Sato Hub's answer could not be read.");

  let signature;
  try {
    signature = await verifyHubSignature(body, { fetchImpl, now: clock(), maxAgeMs: ANSWER_MAX_AGE_MS, ...(deps.jwks ? { jwks: deps.jwks } : {}), ...(deps.pinned ? { pinned: deps.pinned } : {}) });
  } catch (err) {
    if (!(err instanceof HubSignatureError)) throw err;
    // A 503 has no price in it either way; what an unverified one says is not repeated.
    if (res.status === 503) return down("Sato Hub cannot price this right now (HTTP 503).");
    return noPrice(3, "signature_unverified", `the answer could not be shown to come from Sato Hub, so its price is not shown: ${sentence(err.message)}`, { signature_problem: err.code });
  }

  // Answers that need no venue. They name no tokens, so there is nothing to hold them to.
  if (body.status === "needs_input") return noPrice(2, "input_needed", `Sato Hub could not price this as asked. It says: ${sentence(body.message) || "(no reason given)"}`);
  if (body.status === "unsupported_chain") return noPrice(1, "chain_not_supported", `Sato Hub does not preview prices on ${labelOf(ask.chain)}. It says: ${sentence(body.message) || "(no reason given)"}`);
  if (body.status !== "preview" && body.status !== "no_quote") return noPrice(1, "unreadable_answer", "Sato Hub's answer is of a kind this version of the kit does not know, so no price is shown.");

  const wrong = mismatches(body, ask);
  if (wrong.length) return noPrice(3, "response_mismatch", `Sato Hub's answer is not about what was asked, so it is not shown: ${wrong.join("; ")}.`);

  if (body.status === "no_quote") {
    const code = typeof body.code === "string" ? clean(body.code, 60) : null;
    const said = [sentence(body.reason) || "Sato Hub gave no reason.", sentence(body.next_step)].filter(Boolean).join(" ");
    return res.status === 503 ? down(said) : noPrice(1, "no_quote", said, { hub_code: code });
  }
  if (res.status !== 200) return down("Sato Hub cannot price this right now (HTTP 503).");
  return priceCard(body, ask, signature, clock()) ?? noPrice(1, "unreadable_answer", "Sato Hub's answer has no amount the kit can read, so no price is shown.");
}
