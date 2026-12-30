// `sato-agent price`: what a swap on Base would give, as an estimate, for someone with no wallet.
//
// One GET to Sato Hub (/api/swap/preview, its swap-preview/v1 answer). It is NOT the swap path:
//   - it reads nothing in this agent's folder (no wallet, settings, limits, approvals, ledger or last-swap note) and writes
//     nothing, so it works before `init` and leaves no folder behind;
//   - it sends the chain, the two tokens and the amount, with the user agent every request carries (src/version.js): no wallet
//     address, no referral name, no note about an earlier swap. src/satohub.js callTool takes and clears that note, so this never goes through it;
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
import { reasonFor } from "./coverage/chains.js";
import { HubSignatureError, PINNED_HUB_KEYS, verifyHubSignature } from "./hub-signature.js";
import { MCP_URL } from "./satohub.js";
import { clean } from "./text.js";
import { hubHeaders } from "./version.js";

export const PREVIEW_PATH = "/api/swap/preview";
/** The one chain Sato Hub previews. */
export const PREVIEW_CHAIN = "base";
export const PRICE_USAGE = "price --from <symbol|0xToken> --to <symbol|0xToken> --amount <n> [--chain base] [--from-decimals <n>] [--to-decimals <n>]";

const HTTP_TIMEOUT_MS = 30_000; // as the kit's other calls to Sato Hub
const ANSWER_MAX_AGE_MS = 120_000; // a signed swap answer's limit (src/swap/evm.js MAX_AGE_MS)
const CLOCK_SKEW_MS = 30_000; // as src/hub-signature.js
const MAX_DECIMALS = 36; // as src/swap/evm.js
const ZERO_ADDRESS = /^0x0{40}$/i;
const MAX_ANSWER_BYTES = 512 * 1024; // a real answer is a few KB; counted as read, after decompression
const MAX_VENUES = 20; // lines on screen; --json holds them all. Sato Hub lists about seven
const KID = /^[0-9a-f]{8}$/; // src/hub-signature.js: the first 8 hex characters of the key's hash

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

/**
 * An ending with no price. `exit`: 1 no price, 2 something is needed from the person asking, 3 the answer was refused.
 * `details` are extra lines for the screen; what they say is in the JSON under a field of its own.
 */
function noPrice(exit, reason, message, extra = {}) {
  const { needed, retry_after_seconds, details = [], ...rest } = extra;
  const wait = retry_after_seconds === undefined ? "" : retry_after_seconds === null ? " When to ask again is not stated." : ` Ask again in ${retry_after_seconds} s.`;
  const text = `${message}${wait}`;
  const lines = reason === "input_needed" ? [`usage: ${text}`] : exit === 3 ? [`REFUSED ${reason}: ${text}`, `No price is shown. ${NOTHING}`] : [`No price: ${text}`, ...details, NOTHING];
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
  const typed = String(amount);
  if (/^all$/i.test(typed)) throw new AskError("--amount all needs a wallet's balance, and this command reads no wallet: give a number", ["--amount"]);
  // The forms `swap` takes (src/swap/run.js toUnits), checked here because stableUnits reads "1.000.000" as 1.
  if (!/^\d+(\.\d+)?$/.test(typed)) throw new AskError(`not a ${sell.symbol ?? "token"} amount: "${clean(typed, 80)}" (a plain number with at most ${sell.decimals} decimals, like 12.5)`, ["--amount"]);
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

/** The answer's text, or null when it is larger than `max` bytes. It is cut off there, whatever its content-length said. */
async function readCapped(res, max = MAX_ANSWER_BYTES) {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString("utf8");
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
}

/**
 * The refusal for an answer the signature check turned down. The check says `stale` and `future` only after the signature itself
 * held, so those two are Sato Hub's answers with the wrong date, not answers from someone else. The verifier's own message is not
 * repeated: it can hold a key id from an answer nobody has vouched for, and it speaks of swaps.
 */
function signatureRefusal(err, body, pinned, now) {
  const at = Date.parse(body.meta?.signature?.signed_at);
  if (err.code === "stale") {
    return noPrice(3, "answer_too_old", `Sato Hub signed this answer, but ${Math.ceil((now - at) / 1000)} s ago by this computer's clock, and one older than ${ANSWER_MAX_AGE_MS / 1000} s is not shown. Ask again. If it happens again, check this computer's clock.`);
  }
  if (err.code === "future") {
    return noPrice(3, "answer_dated_ahead", `Sato Hub signed this answer, but its date is ${Math.ceil((at - now) / 1000)} s ahead of this computer's clock, so its age cannot be told and it is not shown. Check this computer's clock.`);
  }
  const kid = body.meta?.signature?.kid;
  const shown = typeof kid === "string" && KID.test(kid) ? kid : null;
  let why = "its signature does not check out: it was changed on the way, or it did not come from Sato Hub";
  if (err.code === "missing_signature") why = "it carries no signature";
  else if (err.code === "unknown_kid" && Object.hasOwn(pinned, kid)) why = `Sato Hub's published list of keys does not match what this version of the kit holds for key ${shown ?? "it names"}`;
  else if (err.code === "unknown_kid") why = `it names ${shown ? `signing key ${shown}, which` : "a signing key that"} this version of the kit does not know. If Sato Hub has changed its key, a newer version of the kit will know it`;
  else if (err.code === "key_revoked") why = "Sato Hub has revoked the key that signed it. A newer version of the kit knows the current key";
  else if (Number.isNaN(at)) why = "its signature, or the date on it, cannot be read";
  return noPrice(3, "signature_unverified", `the answer could not be shown to come from Sato Hub, so it is not shown: ${why}.`, { signature_problem: err.code });
}

const named = (t) => t.symbol ?? t.address;
const mismatch = (wrong) => noPrice(3, "response_mismatch", `Sato Hub's answer does not match what was asked, so it is not shown: ${wrong.join("; ")}.`);

/** What must hold for an answer of any status. */
const notAPreview = (body) => (body.kind === "research_preview" && body.signable === false ? [] : ["it is not marked as a price preview that cannot be signed"]);

/**
 * Every way a priced answer, or a "no quote", is not about what was asked, in plain words. Empty when it is. Decimals the person
 * typed are not judged here: Sato Hub stating others is a mistake in the command, not in the answer (typedDecimalsWrong).
 */
function mismatches(body, ask) {
  const out = [];
  const say = (v) => (typeof v === "string" ? clean(v, 80) : NOT_STATED);
  if (!same(body.chain, getChain(ask.chain).hubName)) out.push(`chain ${say(body.chain)}, not ${labelOf(ask.chain)}`);
  if (!same(body.asset_in?.address, ask.sell.address)) out.push(`token sold ${say(body.asset_in?.address)}, not ${ask.sell.address}`);
  if (!same(body.asset_out?.address, ask.buy.address)) out.push(`token bought ${say(body.asset_out?.address)}, not ${ask.buy.address}`);
  if (body.amount_in !== ask.units) out.push(`amount ${say(body.amount_in)}, not ${ask.units} base units`);
  for (const [asset, token] of [[body.asset_in, ask.sell], [body.asset_out, ask.buy]]) {
    const d = asset?.decimals;
    if (d === null || d === undefined) continue;
    if (!Number.isInteger(d)) out.push(`${named(token)} with decimals that cannot be read`);
    else if (token.decimals_from === "kit" && d !== token.decimals) out.push(`${token.symbol} with ${d} decimals, not ${token.decimals}`);
  }
  return out;
}

/** Decimals the person gave that Sato Hub states differently, or null. */
function typedDecimalsWrong(body, ask) {
  for (const [asset, token, flag] of [[body.asset_in, ask.sell, "--from-decimals"], [body.asset_out, ask.buy, "--to-decimals"]]) {
    const d = asset?.decimals;
    if (token.decimals_from !== "you" || d === null || d === undefined || d === token.decimals) continue;
    return noPrice(2, "input_needed", `Sato Hub says the token at ${token.address} has ${d} decimals, not ${token.decimals}, so no price is shown. Check the number on the token's page and correct ${flag}: ${explorerAddress(PREVIEW_CHAIN, token.address)}`, { needed: [flag] });
  }
  return null;
}

/** Why each venue gave no price, in Sato Hub's words, for a "no quote". `named` = Sato Hub's sentence points at the list. */
function venueGaps(list, named) {
  const text = (v, max) => (typeof v === "string" && clean(v, max) ? clean(v, max) : NOT_STATED);
  const known = Array.isArray(list);
  const all = known ? list : [];
  const rows = all.map((g) => ({ venue: text(g?.venue, 60), reason: text(g?.reason, 300) }));
  const lines = rows.length
    ? ["Venues with no price shown, and why (unavailable_venues, in Sato Hub's words):", ...rows.slice(0, MAX_VENUES).map((g) => `  ${g.venue}: ${g.reason}`), ...(rows.length > MAX_VENUES ? [`  and ${rows.length - MAX_VENUES} more (--json lists them all)`] : [])]
    : named
      ? [`unavailable_venues: ${known ? "Sato Hub listed none" : NOT_STATED}.`]
      : [];
  return { unavailable_venues: known ? rows : null, details: lines };
}

const isBps = (v) => Number.isInteger(v) && v > 0 && v <= 10_000;
/** 15 → "0.15%", exactly. */
const percent = (bps) => `${unitsToText(BigInt(bps), 2)}%`;

/** The Sato Hub fee as the answer states it. Anything absent or unreadable is "not stated", never zero. */
function readFee(fee, ask) {
  const none = { state: "not_stated", bps: null, percent: null, token: null, included_in_estimate: null };
  if (fee?.state === "sent" && isBps(fee.bps)) {
    const leg = [ask.sell, ask.buy].find((t) => same(fee.token?.address, t.address)) ?? null;
    const included = typeof fee.included_in_expected_out === "boolean" ? fee.included_in_expected_out : null;
    const where = leg ? `taken in ${named(leg)}` : typeof fee.token?.address === "string" ? "the token named for it is neither of these two" : `the token it is taken in is ${NOT_STATED}`;
    const inside = included === null ? `whether the estimate already has it taken out is ${NOT_STATED}` : included ? "the estimate already has it taken out" : "the estimate does NOT have it taken out yet";
    return {
      view: { state: "stated", bps: fee.bps, percent: percent(fee.bps), token: leg ? named(leg) : null, included_in_estimate: included },
      text: `${percent(fee.bps)} (${fee.bps} bps), ${where}; ${inside}`,
    };
  }
  if (fee?.state === "none_sent") {
    const scheduled = isBps(fee.scheduled?.bps) ? fee.scheduled.bps : null;
    return {
      view: { ...none, state: "none_on_this_quote", ...(scheduled ? { scheduled_bps: scheduled, scheduled_percent: percent(scheduled) } : {}) },
      text: `Sato Hub says this quote carried none, so there is no rate to show; a real swap's quote can carry ${scheduled ? `the scheduled ${percent(scheduled)} (${scheduled} bps)` : "one"}`,
    };
  }
  if (fee?.state === "unknown") return { view: { ...none, state: "unknown" }, text: "not known: Sato Hub says it could not read the fee on this quote. That does not mean zero" };
  return { view: none, text: NOT_STATED };
}

/**
 * How old the quote is, held to the answer's own stale-after figure. Unknown stays null. The age is by this computer's clock, but
 * never less than the time Sato Hub itself took from asking the venues to signing: a clock that runs behind must not make an old
 * quote look new. An answer that says it was already old when it was sent is old, whatever the clock says.
 */
function readAge(freshness, signedAt, now) {
  const at = typeof freshness?.quoted_at === "string" ? Date.parse(freshness.quoted_at) : NaN;
  const after = Number.isFinite(freshness?.stale_after_seconds) && freshness.stale_after_seconds > 0 ? freshness.stale_after_seconds : null;
  const known = Number.isFinite(at) && at - now <= CLOCK_SKEW_MS;
  const here = known ? Math.max(0, now - at) : null;
  const atLeast = known && Number.isFinite(signedAt) ? Math.max(0, signedAt - at) : 0;
  const ms = known ? Math.max(here, atLeast) : null;
  const age = known ? Math.floor(ms / 1000) : null;
  const byHub = known && (at > now || age > Math.floor(here / 1000));
  const past = known && after !== null && ms >= after * 1000;
  const saidOld = freshness?.stale_when_answered === true;
  const stale = past || saidOld ? true : known && after !== null ? false : null;
  const ageText = known
    ? byHub
      ? `asked at least ${age} s ago by Sato Hub's own times (this computer's clock is behind them)`
      : `asked ${age} s ago by this computer's clock`
    : freshness?.quoted_at === undefined || freshness?.quoted_at === null
      ? `age ${NOT_STATED}`
      : "age not known (the time the answer gives cannot be read, or is ahead of this computer's clock)";
  const limit = past
    ? `OLD: past its ${after} s limit, so ask again for a current one`
    : saidOld
      ? "OLD: Sato Hub says it was already old when it answered, so ask again for a current one"
      : after === null
        ? `when it goes stale is ${NOT_STATED}`
        : `treat it as old after ${after} s`;
  return {
    view: { quoted_at: known ? new Date(at).toISOString() : null, age_seconds: age, age_by: known ? (byHub ? "sato_hub_times" : "this_computers_clock") : null, stale_after_seconds: after, stale },
    text: `${ageText}; ${limit}`,
  };
}

const tokenLine = (t) => `${t.symbol ? `${t.symbol} ` : ""}${same(t.address, NATIVE_PLACEHOLDER) ? "(the chain's own coin)" : t.address} · ${t.decimals} decimals${t.decimals_from === "you" ? (t.hub_agrees ? " (the number you gave; Sato Hub says the same)" : " (the number you gave; neither the kit nor Sato Hub checked it)") : ""}`;

/** The card for a verified, matching `preview` answer; null when its estimated amount cannot be read. */
function priceCard(body, ask, signature, now) {
  const units = body.expected_out;
  if (typeof units !== "string" || !/^\d{1,78}$/.test(units) || BigInt(units) === 0n) return null;
  const sell = { ...ask.sell, hub_agrees: body.asset_in?.decimals === ask.sell.decimals };
  const buy = { ...ask.buy, hub_agrees: body.asset_out?.decimals === ask.buy.decimals };
  const amountIn = unitsToText(ask.units, sell.decimals);
  const out = unitsToText(units, buy.decimals);
  const source = typeof body.venue === "string" && body.venue.trim() ? clean(body.venue, 60) : null;
  const fee = readFee(body.sato_fee, ask);
  const age = readAge(body.freshness, Date.parse(signature.signed_at), now);
  const typedDecimals = [sell, buy].some((t) => t.decimals_from === "you");
  const notice = `This is an estimate. ${NOTHING} A real swap gets a new quote, and its amount can differ.${typedDecimals ? " It uses decimals you gave: a wrong number there makes this price wrong." : ""}`;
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
    return noPrice(2, "chain_not_supported", `${reasonFor(chain, "price_preview")} Sato Hub was not asked.`, { needed: ["--chain"] });
  }
  const ask = readAsk(input);
  const hubChain = getChain(ask.chain).hubName;

  const query = new URLSearchParams({ chain: ask.chain, token_in: ask.sell.address, token_out: ask.buy.address, amount: ask.units });
  const timeoutMs = deps.timeoutMs ?? HTTP_TIMEOUT_MS;
  let res;
  let text = null;
  try {
    res = await fetchImpl(`${deps.origin ?? new URL(MCP_URL).origin}${PREVIEW_PATH}?${query}`, {
      method: "GET",
      headers: { accept: "application/json", ...hubHeaders() },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    // Only these two can carry an answer worth reading; the rest are told by their status alone.
    if (res.status === 200 || res.status === 503) text = await readCapped(res);
    else res.body?.cancel().catch(() => {});
  } catch (err) {
    if (err?.name === "TimeoutError" || err?.name === "AbortError") return noPrice(1, "timeout", `Sato Hub did not answer within ${timeoutMs / 1000} s. It was asked once.`);
    return noPrice(1, "unreachable", `Sato Hub could not be reached, or its answer broke off (${clean([err?.message ?? err, err?.cause?.message].filter(Boolean).join(": "), 200)}). It was asked once.`);
  }

  if (res.status === 404) return noPrice(1, "not_offered", "this Sato Hub does not offer price previews yet.");
  if (res.status === 429) return noPrice(1, "rate_limited", "Sato Hub is limiting how often it can be asked from here.", { retry_after_seconds: retryAfter(res, clock()) });
  if (res.status !== 200 && res.status !== 503) return noPrice(1, "http_error", `Sato Hub answered HTTP ${res.status}.`);

  const down = (why, extra = {}) => {
    const wait = retryAfter(res, clock());
    return noPrice(1, "hub_unavailable", why, { ...extra, ...(wait === null ? {} : { retry_after_seconds: wait }) });
  };
  const HTTP_503 = "Sato Hub cannot price this right now (HTTP 503).";
  if (text === null) return res.status === 503 ? down(HTTP_503) : noPrice(1, "unreadable_answer", `Sato Hub's answer is larger than ${MAX_ANSWER_BYTES / 1024} KB, far more than a price needs, so it was not used.`);

  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* handled below, by status */
  }
  const readable = body !== null && typeof body === "object" && !Array.isArray(body);
  if (!readable) return res.status === 503 ? down(HTTP_503) : noPrice(1, "unreadable_answer", "Sato Hub's answer could not be read.");

  const now = clock(); // one reading, so the check and what is said about it agree; the quote's age takes a later one (below)
  let signature;
  try {
    signature = await verifyHubSignature(body, { fetchImpl, now, maxAgeMs: ANSWER_MAX_AGE_MS, ...(deps.jwks ? { jwks: deps.jwks } : {}), ...(deps.pinned ? { pinned: deps.pinned } : {}) });
  } catch (err) {
    if (!(err instanceof HubSignatureError)) throw err;
    // A 503 has no price in it either way; what an unverified one says is not repeated.
    if (res.status === 503) return down(HTTP_503);
    return signatureRefusal(err, body, deps.pinned ?? PINNED_HUB_KEYS, now);
  }

  const other = notAPreview(body);
  if (other.length) return mismatch(other);

  // The two answers that ask no venue. Neither repeats the tokens or the amount, so each is held to what it does say.
  if (res.status === 200 && body.status === "needs_input") {
    // This command always sends the chain, both tokens and the amount, so an answer that misses one is about another request.
    if (!Array.isArray(body.missing)) return mismatch([`which inputs were missing is ${NOT_STATED}`]);
    if (body.missing.length) return mismatch([`it says ${clean(body.missing.join(", "), 80)} was missing, and this command sent it`]);
    const said = sentence(body.message);
    return noPrice(2, "input_needed", `Sato Hub could not price this as asked. ${said ? `Sato Hub says: ${said}` : "It gave no reason."} The amount was sent as ${ask.units} base units. This kind of answer does not name the request, so the kit cannot confirm it is about this one.`);
  }
  if (res.status === 200 && body.status === "unsupported_chain") {
    const wrong = [];
    if (!same(body.requested_chain, hubChain)) wrong.push(`it is about ${typeof body.requested_chain === "string" ? clean(body.requested_chain, 40) : "a chain it does not name"}, not ${labelOf(ask.chain)}`);
    if (!Array.isArray(body.supported_chains)) wrong.push(`which chains it covers is ${NOT_STATED}`);
    else if (body.supported_chains.some((c) => same(c, hubChain))) wrong.push(`it says ${labelOf(ask.chain)} is covered`);
    if (wrong.length) return mismatch(wrong);
    const said = sentence(body.message);
    return noPrice(1, "chain_not_supported", `Sato Hub does not preview prices on ${labelOf(ask.chain)}.${said ? ` Sato Hub says: ${said}` : ""}`);
  }
  if (body.status !== "preview" && body.status !== "no_quote") {
    return res.status === 503 ? down(HTTP_503) : noPrice(1, "unreadable_answer", "Sato Hub's answer is of a kind this version of the kit does not know, so no price is shown.");
  }

  const wrong = mismatches(body, ask);
  if (wrong.length) return mismatch(wrong);
  const typed = typedDecimalsWrong(body, ask);
  if (typed) return typed;

  if (body.status === "no_quote") {
    const said = [sentence(body.reason), sentence(body.next_step)].filter(Boolean).join(" ");
    const extra = { hub_code: typeof body.code === "string" ? clean(body.code, 60) : null, ...venueGaps(body.unavailable_venues, said.includes("unavailable_venues")) };
    const message = said ? `Sato Hub says: ${said}` : "Sato Hub gave no reason.";
    return res.status === 503 ? down(message, extra) : noPrice(1, "no_quote", message, extra);
  }
  if (res.status !== 200) return down(HTTP_503);
  // Read again: the check can spend seconds fetching the key list, and the quote ages meanwhile.
  return priceCard(body, ask, signature, clock()) ?? noPrice(1, "unreadable_answer", "Sato Hub's answer has no amount the kit can read, so no price is shown.");
}
