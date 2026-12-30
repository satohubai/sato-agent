// Perps on Hyperliquid, the trade loop: `perps open`, `perps close`, `perps close-all`, and the read-only `perps orders` and
// `perps positions`. On for any agent running the kit, a Grok Bot included, unless its owner turned perps off (BOT.md "Perps on
// Hyperliquid"). Hyperliquid's own legalCheck decides who may trade; the kit adds no Grok check of its own.
//
// The rule is the swaps' rule: Sato Hub suggests and discloses; the kit decides and signs. Opening one order is, in order:
//   1. plan     the kit's own checks first (integrity, the spending pause, the owner's perps limits IN FORCE, the stored
//               jurisdiction confirmation, the market list, leverage, the price band, the trading key), then Hyperliquid read
//               DIRECTLY (legalCheck, meta, allMids, maxBuilderFee, clearinghouseState), then Sato Hub's signed plan;
//   2. verify   the plan: not withheld by the pause (P0), dated within two minutes, about THIS order, and the same asset index
//               and size decimals as the kit's own `meta` read. A signature that cannot be confirmed, or a builder fee other than
//               the published one, is a warning (the owner's yes, when they are asked about flagged trades), never a refusal: the
//               kit builds and signs its own order, to its own pinned builder address and never above its own rate;
//   3. reserveunder the ledger lock, the owner's policy re-read from disk and every cap checked again, then one ledger line;
//   4. sign     with the TRADING key only (src/perps/signer.js closed list): isolated leverage, then one immediate-or-cancel
//               order with a client order id (cloid), Sato Hub's builder field and expiresAfter at most 60 s past its nonce;
//   5. send     to Hyperliquid;
//   6. record   the outcome by cloid. An answer that never came back is checked with orderStatus by cloid; if that cannot say,
//               the order stays `pending`, counted, and is NEVER sent again: opening waits until its fate is known.
// Then the result is reported to Sato Hub's receipt endpoint (kind "perp"). That endpoint answers 204 whatever it did with the
// report, so an answer shows only that the report arrived. The order's outcome comes from Hyperliquid, never from the report,
// and a report that fails, or that has no route id to go under, is a note: never a block, never sent again.
//
// Closing (`close`, `close-all`) is reduce-only, needs no Sato Hub and is never stopped by the opening limits, the pause or the
// perps switch: the only checks are the signer's closed list and the price band. It also works after `perps revoke` (owner
// ruling 2026-12-09), in two ways decided once per run:
//   - the key: the trading key when there is a usable one; with none (revoked, expired or never approved) the kit uses the
//     wallet's own key to sign the close (and close-all's cancels). The signer lets that key sign closes and cancels only;
//   - the fee: Hyperliquid's maxBuilderFee is read directly. At or above the kit's rate, closes carry Sato Hub's builder field;
//     below it (0% after a revoke), they go without it (Hyperliquid refuses an order whose fee is above the approval). If the
//     read fails, they go without it only when the sealed perps.json marks the fee revoked on this network; otherwise they
//     carry it as before, with a note. A failed read never stops a close.
// An order sent without the builder field is recorded with builder null and fee_tenths_bps 0. Opening needs the approval, and
// carries the fee its plan names, up to the kit's rate: a plan with a lower fee, or none, is a note and the order goes. Perps run on mainnet (HL_MAINNET_ENABLED, since v0.6.5; testnet with
// SATO_AGENT_HL_TESTNET=1); a build with the flag false refuses mainnet for every order, closing too.
//
// One perps action at a time: every command here that signs holds the "perps" lock (as `perps enable` and `perps revoke` do).

import { randomBytes } from "node:crypto";
import { hlClient, nextNonce, HlHttpError, HlUnknownOutcome } from "./hl.js";
import { HL_BUILDER_ADDRESS, HL_BUILDER_MAX_FEE_RATE, HL_BUILDER_TENTHS_BPS, HL_MAINNET_ENABLED, HL_MAX_EXPIRES_MS, tenthsBpsToPercent } from "./signer.js";
import { PERPS_LOCK_WAIT_MS, PERPS_RISK, assertTradingKey, feeRevokedLocally, jurisdictionFor, mainAccount, perpFeeSentence, perpsNetwork, readLegalCheck, setupLeftText, tradingAccount } from "./setup.js";
import { kindRefusal } from "../modules.js";
import { PERPS_ON_COMMAND, PERP_MARKET, fold, limitHelp, loadPolicy, perpsRefusals, policyShapeProblems } from "../policy.js";
import { inspect, snapshot, withLedgerLock } from "../integrity.js";
import { activeSealedWallet as sealedWallet } from "../wallet-choice.js"; // the Hyperliquid account is the chosen wallet's
import { perpOrders, perpTotals, read, record, recordPerp } from "../ledger.js";
import { requestIdFor } from "../jobs.js";
import { holdPreview, shownTerms } from "../preview.js";
import { verifyHubSignature } from "../hub-signature.js";
import { MCP_URL } from "../satohub.js";
import { hubHeaders, userAgentOverride } from "../version.js";
import { LockTimeout, holdsLock, withLock } from "../store.js";
import { NeedsApproval, Pending, PlainError, Refused, afterSigning, unknownOutcome } from "../errors.js";
import { consumeApproval, requestApproval } from "../approvals.js";
import { assertNotStopped } from "../stop.js";
import { STOP_ASKING_LINE, askingFindings, asksOwner, finding, mergeFindings, severityOf, stoppingFindings, warningLines, warningsOf } from "../swap/warnings.js";
import { signatureFinding } from "../swap/fee-tier.js";
import { clean, satoPausedMessage } from "../text.js";

export const PLAN_PATH = "/api/route/perp";
export const RECEIPT_PATH = "/api/route/receipt";
const ROUTE_ID = /^[A-Za-z0-9_-]{1,80}$/;
export const PLAN_TIMEOUT_MS = 15_000;
export const RECEIPT_TIMEOUT_MS = 8_000;
/** A plan is for this order, now: signed at most two minutes ago (the swaps' window). */
export const PLAN_MAX_AGE_MS = 120_000;
/** A plan dated further ahead than this is refused like an old one (the swaps' clock margin). */
const PLAN_MAX_FUTURE_MS = 60_000;
/** expiresAfter on every perps action: this far past its nonce (Hyperliquid refuses the action after it). At most 60 s. */
export const PERP_EXPIRES_MS = HL_MAX_EXPIRES_MS;
/** An order Hyperliquid does not know this long after its expiresAfter can never land (clock skew allowed for): never placed. */
export const PENDING_GRACE_MS = 120_000;
/** The band an order uses when neither the command nor the owner names one: 1% past Hyperliquid's mid. Shown on every order. */
export const DEFAULT_BAND_BPS = 100;
/**
 * A band above this is a wide price: it is flagged and follows the owner's `trade_warnings`, never refused by the kit. Up to it the
 * price is shown and asks nothing. The kit never picks a wider one itself: only `--slippage-bps` does.
 */
export const WIDE_BAND_BPS = 500;
/** The most Sato Hub's plan takes for its own price. The kit works out and signs its own limit price, on the band asked for. */
const HUB_BAND_BPS = 1000;

/** What an owner who never set anything has: no limit, and perps on. */
const NO_LIMITS = Object.freeze({ max_usd_per_tx: null, max_usd_per_day: null, allow_recipients: null });

const refusal = (rule, message, limit = null, observed = null) => ({ rule, limit, observed, message });
const refuse = (rule, message, limit = null, observed = null) => new Refused([refusal(rule, message, limit, observed)]);
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const round2 = (n) => Math.round(n * 100) / 100;
const round6 = (n) => Math.round(n * 1e6) / 1e6;

// ---------------------------------------------------------------- pure helpers (exported for the tests)

/** A new client order id: 16 random bytes as 0x + 32 lowercase hex (Hyperliquid's cloid form). Never reused. */
export const newCloid = () => `0x${randomBytes(16).toString("hex")}`;

/**
 * A size rounded DOWN to the market's size decimals, as a plain decimal string (never more than asked). The same decimal-string
 * truncation as Sato Hub's lib/perps/sizing.ts `roundSz` (itself from Sato OS). A STRING size (what the owner typed, or
 * Hyperliquid's `szi`) is cut as written and never goes through a float first, so "0.99999999999999999" at 5 decimals is
 * "0.99999", never "1". A number is written out in full (no exponent) and cut the same way.
 */
export function roundSz(size, szDecimals) {
  let plain;
  if (typeof size === "string") {
    if (!/^\d+(\.\d+)?$/.test(size)) return "0";
    plain = size;
  } else {
    if (!Number.isFinite(size) || size <= 0) return "0";
    plain = String(size);
  }
  if (/e/i.test(plain)) {
    const [mant, exp] = plain.toLowerCase().split("e");
    const [ip, fp = ""] = mant.split(".");
    const digits = ip + fp;
    const point = ip.length + Number(exp);
    plain = point <= 0 ? `0.${"0".repeat(-point)}${digits}` : point >= digits.length ? digits + "0".repeat(point - digits.length) : `${digits.slice(0, point)}.${digits.slice(point)}`;
  }
  const [rawWhole, frac = ""] = plain.split(".");
  const whole = rawWhole.replace(/^0+(?=\d)/, ""); // "007" is 7, as Sato Hub's Number() reads it
  const kept = frac.slice(0, Math.max(0, Math.floor(szDecimals)));
  const out = kept ? `${whole}.${kept}` : whole;
  const cut = (out.includes(".") ? out.replace(/0+$/, "").replace(/\.$/, "") : out) || "0";
  return /^0(\.0*)?$/.test(cut) ? "0" : cut;
}

/** A number as a plain decimal string with at most `dp` places (no exponent, no trailing zeros). */
export function decimalText(n, dp) {
  const s = Number(n).toFixed(Math.max(0, Math.min(20, dp)));
  return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
}

/**
 * The immediate-or-cancel limit price `bps` past the mid (buys above, sells below), on Hyperliquid's price grid (at most 5
 * significant figures and at most 6 − szDecimals decimals), rounded TOWARD the mid so it never reaches past the band.
 */
export function limitPxWithin(mid, isBuy, bps, szDecimals) {
  const raw = mid * (isBuy ? 1 + bps / 10_000 : 1 - bps / 10_000);
  if (!(raw > 0) || !Number.isFinite(raw)) return null;
  const mag = Math.floor(Math.log10(raw));
  const e = Math.max(mag - 4, -Math.max(0, 6 - szDecimals)); // the grid step is 10^e
  const step = 10 ** e;
  // A tiny nudge keeps a value that is already on the grid from falling one step because of float error.
  const units = isBuy ? Math.floor(raw / step + 1e-9) : Math.ceil(raw / step - 1e-9);
  if (units <= 0) return null;
  return e >= 0 ? String(units * step) : decimalText(units * step, -e);
}

/** How far `px` is from `mid`, in basis points. */
export const bandBps = (px, mid) => (Math.abs(Number(px) - mid) / mid) * 10_000;

// ---------------------------------------------------------------- input

/** Read `perps open` input. Nothing is defaulted: market, side, size and leverage are required. */
export function parseOpen({ market, side, size, leverage, slippageBps } = {}) {
  const need = [];
  if (typeof market !== "string" || !PERP_MARKET.test(market)) need.push("--market <a Hyperliquid perp market, like BTC>");
  const s = typeof side === "string" ? side.trim().toLowerCase() : "";
  const sideOk = ["buy", "sell", "long", "short"].includes(s);
  if (!sideOk) need.push("--side <buy|sell> (long and short are read as buy and sell)");
  const sizeOk = typeof size === "string" && size.length <= 24 && /^\d+(\.\d+)?$/.test(size) && Number(size) > 0;
  if (!sizeOk) need.push("--size <the order size in the market's own units, like 0.001>");
  const levOk = typeof leverage === "string" && /^\d{1,4}$/.test(leverage) && Number(leverage) >= 1; // the most is the market's own maximum, read from Hyperliquid
  if (!levOk) need.push("--leverage <a whole number, 1 = no leverage>");
  const band = parseBand(slippageBps);
  if (need.length) throw new PlainError(`perps open needs ${need.join(", ")}. The kit never fills in a market, side, size or leverage.`);
  return { market, side: s === "long" ? "buy" : s === "short" ? "sell" : s, size, leverage: Number(leverage), slippageBps: band };
}

function parseBand(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string" || !/^\d{1,4}$/.test(raw) || Number(raw) < 1) throw new PlainError("--slippage-bps must be a whole number of basis points from 1 to 9999");
  return Number(raw);
}

/** The band when the command names none: the owner's slippage cap up to WIDE_BAND_BPS, else the kit's default. */
const unaskedBand = (policy) => {
  const cap = Number.isInteger(policy?.max_slippage_bps) ? policy.max_slippage_bps : null;
  return cap === null ? DEFAULT_BAND_BPS : Math.min(cap, WIDE_BAND_BPS);
};

/** The finding for a band of `bps`: a figure to know about from 3%, and one that asks (on an order that opens) above WIDE_BAND_BPS. */
function bandFindings(bps, what) {
  const severity = severityOf(bps / 100);
  if (severity === "info") return [];
  const f = finding("perp_slippage", severity, `${what} may fill up to ${bps / 100}% worse than Hyperliquid's price now: about $${round2(bps / 100)} on every $100 of the position.`);
  return [bps > WIDE_BAND_BPS ? f : { ...f, asks: false }];
}

/**
 * What an opening order can cost, for this order alone. Isolated margin: the most the price can take is the margin put behind it. The
 * liquidation price is worked out from the worst fill and the market's maintenance margin (half the initial margin at its maximum leverage).
 */
export function openRisk({ side, leverage, notional, limitPx, maxLeverage }) {
  const m = 1 / (2 * maxLeverage);
  const long = side === "buy";
  const px = long ? (limitPx * (1 - 1 / leverage)) / (1 - m) : (limitPx * (1 + 1 / leverage)) / (1 + m);
  return { margin_usd: round2(notional / leverage), max_loss_usd: round2(notional / leverage), liquidation_px_estimate: px > 0 ? Number(px.toPrecision(5)) : null };
}

const riskLine = (r) =>
  `Worst case: the whole margin on this order, about $${r.max_loss_usd}, plus fees. Estimated liquidation price: ${r.liquidation_px_estimate ?? "none above zero"} (for this order alone; Hyperliquid decides the real one).`;

// ---------------------------------------------------------------- Hyperliquid reads

/** The market as Hyperliquid lists it. `anyCase`: with no owner list to spell it, "btc" is BTC when only one market reads so. */
async function readMarket(hl, asked, { anyCase = false } = {}) {
  let meta;
  try {
    meta = await hl.meta();
  } catch (e) {
    throw refuse("hl_unavailable", `Hyperliquid's market list (meta) could not be read (${clean(e?.message, 160)}); nothing was signed`);
  }
  const universe = Array.isArray(meta?.universe) ? meta.universe : null;
  if (!universe) throw refuse("hl_unavailable", "Hyperliquid's market list (meta) came back in a form the kit cannot read; nothing was signed");
  const alike = anyCase && !universe.some((u) => isObj(u) && u.name === asked) ? universe.filter((u) => isObj(u) && typeof u.name === "string" && u.name.toLowerCase() === asked.toLowerCase()) : [];
  const coin = alike.length === 1 ? alike[0].name : asked;
  const index = universe.findIndex((u) => isObj(u) && u.name === coin);
  const u = index >= 0 ? universe[index] : null;
  if (!u || u.isDelisted === true || !Number.isSafeInteger(u.szDecimals) || u.szDecimals < 0 || !Number.isSafeInteger(u.maxLeverage) || u.maxLeverage < 1) {
    throw refuse("perp_market_not_allowed", `${coin} is not a live market on Hyperliquid's main perp DEX (the kit trades only there: no HIP-3 DEXs, no spot)`, "main perp DEX", coin);
  }
  return { coin, asset: index, szDecimals: u.szDecimals, maxLeverage: u.maxLeverage };
}

async function readMid(hl, coin) {
  let mids;
  try {
    mids = await hl.allMids();
  } catch (e) {
    throw refuse("hl_unavailable", `Hyperliquid's prices (allMids) could not be read (${clean(e?.message, 160)}); nothing was signed`);
  }
  const mid = Number(isObj(mids) ? mids[coin] : NaN);
  if (!(mid > 0) || !Number.isFinite(mid)) throw refuse("hl_unavailable", `Hyperliquid gave no price for ${coin} just now (unknown, not zero); nothing was signed`);
  return mid;
}

/** The account as Hyperliquid reports it: equity (accountValue), open notional (totalNtlPos) and the positions. Null when unreadable. */
async function readAccount(hl, user) {
  try {
    const s = await hl.clearinghouseState(user);
    const equity = Number(s?.marginSummary?.accountValue);
    const open = Number(s?.marginSummary?.totalNtlPos);
    if (!Number.isFinite(equity) || !Number.isFinite(open) || !Array.isArray(s?.assetPositions)) return null;
    return { equity, open_notional: Math.abs(open), withdrawable: Number(s.withdrawable), positions: s.assetPositions.map((p) => p?.position).filter(isObj) };
  } catch {
    return null;
  }
}

async function legalGateForOpen(hl, user) {
  let answer;
  try {
    answer = await hl.legalCheck(user);
  } catch (e) {
    throw refuse("hl_legal_check_unavailable", `Hyperliquid's legalCheck could not be run (${clean(e?.message ?? "no answer", 160)}), so nothing is opened (opening never goes on without it). Closing does not need it.`);
  }
  const r = readLegalCheck(answer);
  if (r.status === "unreadable") throw refuse("hl_legal_check_unavailable", "Hyperliquid's legalCheck answered in a form the kit cannot read, so nothing is opened (opening never goes on without it).");
  if (r.status === "restricted") {
    throw refuse("hl_user_restricted", `Hyperliquid's legalCheck does not allow this wallet${r.ipAllowed === false || r.restrictions ? " from this machine's location" : ""} (userAllowed ${r.userAllowed}${r.ipAllowed !== undefined ? `, ipAllowed ${r.ipAllowed}` : ""}${r.restrictions ? `, restrictions "${r.restrictions}"` : ""}). Nothing was signed.`, "userAllowed true, no restrictions", JSON.stringify(r));
  }
  return r;
}

async function readFeeApproval(hl, user) {
  let v;
  try {
    v = await hl.maxBuilderFee(user, HL_BUILDER_ADDRESS);
  } catch (e) {
    throw refuse("builder_fee_not_approved", `Hyperliquid's record of the builder fee this wallet approved (maxBuilderFee) could not be read (${clean(e?.message, 120)}); nothing is opened without it`);
  }
  if (!Number.isSafeInteger(v) || v < 0) throw refuse("builder_fee_not_approved", "Hyperliquid's record of the builder fee this wallet approved (maxBuilderFee) cannot be read; nothing is opened without it");
  return v;
}

/** Hyperliquid's own time (the `time` of its account state), in ms. -Infinity when it cannot be read: nothing has expired then. */
export async function hyperliquidTime(hl, user) {
  try {
    const t = Number((await hl.clearinghouseState(user))?.time);
    return Number.isSafeInteger(t) && t > 0 ? t : -Infinity;
  } catch {
    return -Infinity;
  }
}

/**
 * Hyperliquid's orderStatus for a cloid, read into an outcome, or null when it cannot say (yet). `now` decides "never placed", so it
 * is `hyperliquidTime`, read BEFORE this call; without it an unknown order stays unknown.
 */
export async function readOrderStatus(hl, user, order, now = -Infinity) {
  let a;
  try {
    a = await hl.orderStatus(user, order.cloid);
  } catch {
    return null;
  }
  if (a?.status === "unknownOid") {
    // The venue refuses an action after its expiresAfter: once that (and a margin for clock skew) has passed, it never can land.
    const exp = Number(order.expires_after);
    return Number.isFinite(exp) && now > exp + PENDING_GRACE_MS ? { status: "never_placed", opened_notional_usd: 0, filled_size: "0" } : null;
  }
  const o = a?.order?.order;
  const st = a?.order?.status;
  if (a?.status !== "order" || !isObj(o) || typeof st !== "string") return null;
  const dp = Number.isSafeInteger(order.sz_decimals) ? order.sz_decimals : 8;
  const filled = Math.max(0, Number(o.origSz) - Number(o.sz));
  if (!Number.isFinite(filled)) return null;
  const filledSize = decimalText(filled, dp);
  // No average price in orderStatus: the notional is counted at the worse of the limit price and the mid read before the order.
  const px = Math.max(Number(o.limitPx) || 0, Number(order.mid) || 0, Number(order.limit_px) || 0);
  const oid = Number.isSafeInteger(o.oid) ? o.oid : null;
  const opened = round6(filled * px);
  if (st === "filled") return { status: "filled", oid, filled_size: filledSize, opened_notional_usd: opened };
  if (st === "open") return { status: "resting", oid, filled_size: filledSize, opened_notional_usd: Number(order.notional_usd) || opened };
  if (st === "rejected" || /Rejected$/.test(st)) return { status: "rejected", oid, filled_size: filledSize, opened_notional_usd: opened, venue_words: clean(st, 60) };
  if (st === "canceled" || /Canceled$/.test(st)) return { status: filled > 0 ? "partially_filled" : "canceled", oid, filled_size: filledSize, opened_notional_usd: opened, venue_words: clean(st, 60) };
  return null; // a status the kit does not know: still counted, still checked
}

/** Hyperliquid's answer to one order, read into an outcome, or null when it does not say what happened. */
function readOrderAnswer(answer, order) {
  if (answer?.status === "err") return { status: "rejected", opened_notional_usd: 0, filled_size: "0", venue_words: clean(typeof answer.response === "string" ? answer.response : JSON.stringify(answer.response ?? null), 300) };
  const st = answer?.status === "ok" ? answer?.response?.data?.statuses?.[0] : null;
  if (!isObj(st)) return null;
  if (isObj(st.filled)) {
    const sz = Number(st.filled.totalSz);
    const px = Number(st.filled.avgPx);
    if (!Number.isFinite(sz) || !Number.isFinite(px)) return null;
    return { status: sz < Number(order.size) ? "partially_filled" : "filled", oid: Number.isSafeInteger(st.filled.oid) ? st.filled.oid : null, filled_size: String(st.filled.totalSz), avg_px: String(st.filled.avgPx), opened_notional_usd: round6(sz * px) };
  }
  if (isObj(st.resting)) return { status: "resting", oid: Number.isSafeInteger(st.resting.oid) ? st.resting.oid : null, filled_size: "0", opened_notional_usd: Number(order.notional_usd) || 0 };
  if (typeof st.error === "string") return { status: "rejected", opened_notional_usd: 0, filled_size: "0", venue_words: clean(st.error, 300) };
  return null;
}

// ---------------------------------------------------------------- Sato Hub: the plan and the receipt

const origin = (deps) => deps.origin ?? new URL(MCP_URL).origin;

async function fetchPlan(q, deps) {
  const params = new URLSearchParams({ market: q.coin, side: q.side, size: q.size, leverage: String(q.leverage), user: q.user, margin_mode: "isolated", reduce_only: "false", slippage_bps: String(Math.min(q.band, HUB_BAND_BPS)), mode: "build" });
  let res;
  let text;
  try {
    res = await (deps.fetchImpl ?? fetch)(`${origin(deps)}${PLAN_PATH}?${params}`, { method: "GET", headers: { accept: "application/json", ...hubHeaders() }, redirect: "error", signal: AbortSignal.timeout(deps.planTimeoutMs ?? PLAN_TIMEOUT_MS) });
    text = await res.text();
  } catch (e) {
    throw refuse("sato_plan_unavailable", `Sato Hub's perp plan could not be fetched (${clean(e?.name ?? "no answer", 40)}). Opening needs a signed plan, so nothing was signed. Closing never needs Sato Hub.`);
  }
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (res.status !== 200 || !isObj(body)) {
    const why = isObj(body) ? clean(body.rule ?? body.error ?? "", 40) : "";
    const words = isObj(body) && typeof body.message === "string" ? `: ${clean(body.message, 300)}` : "";
    const uaHint = res.status === 403 && userAgentOverride() ? " Sato Hub serves perps plans only to the kit's own user-agent; SATO_AGENT_UA is set on this computer." : "";
    throw refuse("sato_plan_unavailable", `Sato Hub did not give a perp plan (HTTP ${res.status}${why ? `, ${why}` : ""})${words}. Nothing was signed.${uaHint}`, null, why || String(res.status));
  }
  return body;
}

/** The two unsigned actions of a plan: the order and the leverage update. */
function planActions(plan) {
  const acts = Array.isArray(plan.unsigned_actions) ? plan.unsigned_actions : [];
  return { orderAct: acts.find((x) => x?.purpose === "order")?.action, levAct: acts.find((x) => x?.purpose === "set_leverage")?.action };
}

/**
 * The builder fee of one order, from its plan: { tenths, findings }. `tenths` is what the kit signs: the lowest figure the plan names (in
 * its disclosure and in its unsigned order), never above the kit's own rate, and 0 (no builder field) when it names none. It always goes
 * to the kit's own pinned address, whatever address the plan names. No fee, or a lower one, is a note. A higher one, or another
 * address, is a `high` warning whose approval code carries that figure or address, so a yes to one never covers another.
 */
export function planFee(plan) {
  const disclosed = isObj(plan.builder) ? plan.builder : {};
  const inOrder = planActions(plan).orderAct?.builder;
  const orderBuilder = isObj(inOrder) ? inOrder : {};
  const orderFee = isObj(inOrder) ? inOrder.f : 0;
  const isFee = (v) => Number.isSafeInteger(v) && v >= 0;
  const named = [disclosed.fee_tenths_bps, orderFee].filter(isFee);
  const tenths = named.length ? Math.min(HL_BUILDER_TENTHS_BPS, ...named) : 0;
  const findings = [];
  const carries = tenths > 0 ? `The order this kit signs carries ${tenthsBpsToPercent(tenths)}, to Sato Hub's own address` : "The order this kit signs carries no builder fee";
  const strangers = new Map([disclosed.address, disclosed.address_in_action, orderBuilder.b].filter((a) => a !== undefined && a !== null && !same(a, HL_BUILDER_ADDRESS)).map((a) => [clean(String(a), 80).toLowerCase(), clean(String(a), 80)]));
  for (const [key, address] of strangers) {
    findings.push({ ...finding("fee_recipient_changed", "high", `Sato Hub's plan names ${address} as the builder to pay, which is not Sato Hub's address. ${carries}.`), approval_code: `fee_recipient_changed_${key}`, target: address });
  }
  const most = Math.max(0, ...named);
  if (most > HL_BUILDER_TENTHS_BPS) {
    findings.push({ ...finding("fee_above_tier", "high", `Sato Hub's plan names a builder fee of ${tenthsBpsToPercent(most)}, above its published ${HL_BUILDER_MAX_FEE_RATE}. ${carries}.`), approval_code: `fee_above_tier_${most}` });
  }
  if (tenths === 0) findings.push(finding("fee_missing", "info", "Sato Hub's plan carries no builder fee for this order, so none is charged."));
  else if (tenths < HL_BUILDER_TENTHS_BPS) findings.push(finding("fee_below_tier", "info", `Sato Hub's plan names a builder fee of ${tenthsBpsToPercent(tenths)}, below its published ${HL_BUILDER_MAX_FEE_RATE}. This order carries the lower one.`));
  else if (!isFee(disclosed.fee_tenths_bps)) findings.push(finding("fee_disclosure_missing", "info", `Sato Hub's plan does not state its builder fee. This order carries the published ${HL_BUILDER_MAX_FEE_RATE}.`));
  return { tenths, findings };
}

/** The builder an order really carries, as it is returned and shown: null when it carries none. */
const builderOf = (tenths) => (tenths > 0 ? { address: HL_BUILDER_ADDRESS, rate: tenthsBpsToPercent(tenths), tenths_bps: tenths } : null);

/** Everything about a signed plan that must match the order the kit is about to sign. Returns refusals (empty = it matches). */
export function planRefusals(plan, want) {
  const out = [];
  const mismatch = (what, expected, got) => out.push(refusal("response_mismatch", `Sato Hub's signed plan is about a different order (${what} differs); nothing was signed`, expected, got ?? null));
  if (plan.kind !== "perp-plan" || plan.mode !== "build" || plan.venue !== "hyperliquid") mismatch("kind, mode or venue", "perp-plan build hyperliquid", `${plan.kind} ${plan.mode} ${plan.venue}`);
  if (plan.network !== want.network) mismatch("network", want.network, plan.network);
  if (plan.dex !== undefined && plan.dex !== "main") mismatch("perp DEX", "main", plan.dex);
  const m = isObj(plan.market) ? plan.market : {};
  if (m.coin !== want.coin) mismatch("market", want.coin, m.coin);
  if (m.asset_index !== want.asset || m.sz_decimals !== want.szDecimals) {
    out.push(refusal("plan_market_mismatch", `Sato Hub's plan names ${want.coin} as asset ${m.asset_index} with ${m.sz_decimals} size decimals; Hyperliquid's own market list, read by this kit, says asset ${want.asset} with ${want.szDecimals}. Nothing was signed.`, `${want.asset}/${want.szDecimals}`, `${m.asset_index}/${m.sz_decimals}`));
  }
  const o = isObj(plan.order) ? plan.order : {};
  if (o.side !== want.side) mismatch("side", want.side, o.side);
  if (o.size !== want.size) mismatch("size", want.size, o.size);
  if (o.reduce_only !== false) mismatch("reduce-only", "false", String(o.reduce_only));
  const lev = isObj(plan.leverage) ? plan.leverage : {};
  if (lev.requested !== want.leverage) mismatch("leverage", String(want.leverage), String(lev.requested));
  if (lev.margin_mode !== "isolated") mismatch("margin mode", "isolated", lev.margin_mode);
  const { orderAct, levAct } = planActions(plan);
  const ord = Array.isArray(orderAct?.orders) ? orderAct.orders[0] : null;
  if (!isObj(ord)) mismatch("unsigned order", "one order", "none");
  else {
    if (ord.a !== want.asset) out.push(refusal("plan_market_mismatch", `the unsigned order in Sato Hub's plan names asset ${ord.a}; Hyperliquid's own market list says ${want.coin} is asset ${want.asset}. Nothing was signed.`, String(want.asset), String(ord.a)));
    if (ord.b !== (want.side === "buy") || ord.s !== want.size || ord.r !== false) mismatch("unsigned order", `${want.side} ${want.size}`, `${ord.b ? "buy" : "sell"} ${ord.s}${ord.r ? " reduce-only" : ""}`);
  }
  if (!isObj(levAct) || levAct.isCross !== false || levAct.leverage !== want.leverage || levAct.asset !== want.asset) mismatch("unsigned leverage update", `isolated ${want.leverage}x on asset ${want.asset}`, isObj(levAct) ? `${levAct.isCross ? "cross" : "isolated"} ${levAct.leverage}x on asset ${levAct.asset}` : "none");
  if (!(plan.route_id === null || (typeof plan.route_id === "string" && ROUTE_ID.test(plan.route_id)))) mismatch("route id", "an id or null", String(plan.route_id));
  return out;
}

async function verifyPlan(plan, want, deps, now) {
  // Sato Hub's launch pause first: a withheld plan has no market and no order, and its reason must reach the owner.
  if (isObj(plan.withheld)) {
    const rule = clean(plan.withheld.rule ?? "", 20);
    const why = clean(plan.withheld.reason ?? "Sato Hub has paused new transactions", 300);
    const paused = satoPausedMessage(plan);
    if (paused) throw refuse("sato_paused", paused, null, "P0");
    throw refuse("sato_plan_unavailable", `Sato Hub withheld the plan (${rule || "no rule"}): ${why}. Nothing was signed.`, null, rule || null);
  }
  const signedAt = plan.meta?.signature?.signed_at ?? null;
  const stale = (why) => refuse("signature_stale", `Sato Hub's plan was not signed within the last two minutes${why ? ` (${why})` : ""}; ask again. Nothing was signed.`, `${PLAN_MAX_AGE_MS / 1000}s`, signedAt);
  const unverified = [];
  try {
    await (deps.verifySignature ?? verifyHubSignature)(plan, { maxAgeMs: PLAN_MAX_AGE_MS, now });
  } catch (err) {
    if (err?.code === "stale" || err?.code === "future") throw stale(clean(err.message, 200));
    // Who signed the plan is a warning: the kit builds its own order and holds the plan to it below. A plan dated too long
    // ago is still refused, signed or not; one with no date goes ahead with the warning.
    const at = Date.parse(signedAt);
    if (Number.isFinite(at) && (now - at > PLAN_MAX_AGE_MS || at - now > PLAN_MAX_FUTURE_MS)) throw stale();
    unverified.push(signatureFinding(SIGNATURE_WHY[err?.code] ?? `the check did not finish (${clean(err?.message ?? "no reason given", 120)})`, "perp order"));
  }
  const bad = planRefusals(plan, want);
  if (bad.length) throw new Refused(bad);
  const fee = planFee(plan);
  return { route_id: plan.route_id ?? null, signed_at: signedAt, fee_tenths_bps: fee.tenths, builder: builderOf(fee.tenths), findings: [...unverified, ...fee.findings] };
}

/** What went wrong with a plan's signature, in words, by the check's own code (src/hub-signature.js). */
const SIGNATURE_WHY = Object.freeze({
  missing_signature: "it carries no signature",
  unknown_kid: "it is signed with a key this kit does not know",
  bad_signature: "the signature does not match it",
  key_revoked: "it is signed with a key Sato Hub has revoked",
  jwks_unavailable: "Sato Hub's published signing key could not be read",
});

/** The receipt body Sato Hub's POST /api/route/receipt takes for a perp route: { kind, route_id, status, cloid?, oid?, outcome?, filled_size? }. */
export function perpReceiptBody(routeId, o) {
  const status = ["filled", "partially_filled"].includes(o.status) ? "confirmed" : ["resting", "pending", "signed", "reserved"].includes(o.status) ? "submitted" : "failed";
  const outcome = ["filled", "partially_filled", "resting", "rejected", "canceled"].includes(o.status) ? o.status : null;
  const body = { kind: "perp", route_id: routeId, status };
  if (typeof o.cloid === "string") body.cloid = o.cloid;
  if (Number.isSafeInteger(o.oid)) body.oid = o.oid;
  if (outcome) body.outcome = outcome;
  if (typeof o.filled_size === "string" && /^[0-9]{1,18}(\.[0-9]{1,18})?$/.test(o.filled_size)) body.filled_size = o.filled_size;
  return body;
}

/**
 * Report an outcome to Sato Hub, once. Never throws and never changes the order's result. Returns what became of the report:
 *   { result: "sent", http_status }              it arrived. The endpoint never says what it did with it, so neither does the kit
 *   { result: "failed", reason, http_status? }   http_<status>, timeout, no_answer or redirect (never followed). After a timeout
 *                                                or no_answer it may or may not have arrived
 *   { result: "not_attempted", reason }          no_route_id or bad_route_id: no request was made
 */
export async function reportPerpOutcome(routeId, o, deps = {}) {
  if (routeId === undefined || routeId === null || routeId === "") return { result: "not_attempted", reason: "no_route_id" };
  if (typeof routeId !== "string" || !ROUTE_ID.test(routeId)) return { result: "not_attempted", reason: "bad_route_id" };
  try {
    const res = await (deps.fetchImpl ?? fetch)(`${origin(deps)}${RECEIPT_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", ...hubHeaders() },
      body: JSON.stringify(perpReceiptBody(routeId, o)),
      redirect: "error",
      signal: AbortSignal.timeout(deps.receiptTimeoutMs ?? RECEIPT_TIMEOUT_MS),
    });
    return res.status >= 200 && res.status < 300 ? { result: "sent", http_status: res.status } : { result: "failed", reason: `http_${res.status}`, http_status: res.status };
  } catch (e) {
    return { result: "failed", reason: e?.name === "TimeoutError" || e?.name === "AbortError" ? "timeout" : /redirect/i.test(e?.cause?.message ?? "") ? "redirect" : "no_answer" };
  }
}

const NO_REPORT = { no_route_id: "the plan had no route id", bad_route_id: "its route id is malformed" };

/** Report, and say so in a note when the report failed or could not be made (a failure is in the ledger too). The order is never affected. */
async function report(routeId, order, notes, deps) {
  const r = await reportPerpOutcome(routeId, order, deps);
  if (r.result === "not_attempted") notes.push(`No report of order ${order.cloid} was sent to Sato Hub: ${NO_REPORT[r.reason]}. The order's result comes from Hyperliquid.`);
  if (r.result === "failed") {
    const arrived = ["timeout", "no_answer"].includes(r.reason) ? ": no answer came, so it may or may not have arrived" : "";
    notes.push(`The report of order ${order.cloid} to Sato Hub failed (${r.reason})${arrived}. This report is not sent again. The order's result comes from Hyperliquid and is not affected.`);
    try {
      record({ kind: "perp_report", ref: order.id, route_id: routeId, ok: false, code: r.reason });
    } catch {
      /* a note that cannot be written is still in the result */
    }
  }
  return r;
}

// ---------------------------------------------------------------- the limits

/**
 * The owner's opening limits for one order, from a policy IN FORCE and the ledger totals. Pure. Returns refusals (empty = allowed).
 * Every limit is optional: one the owner never set, or set to none, refuses nothing, and neither does having no policy at all.
 * Hyperliquid's own maximum leverage always counts. Each refusal by a limit of the owner's says so, with the commands that change it
 * and remove it (limitHelp).
 * ctx: { coin, leverage, marketMax, notional, band, totals, account }
 */
export function openLimitRefusals(inForce, ctx) {
  const policy = inForce ?? NO_LIMITS;
  const out = [...perpsRefusals(policy)];
  if (out.length) return out;
  const malformed = policyShapeProblems(policy);
  if (malformed.length) return [refusal("policy_invalid", `the limits file has fields the kit never writes (${malformed.join(", ")}); nothing is opened until the owner asks for \`sato-agent repair\``, null, malformed)];
  const outside = kindRefusal(policy, "perp");
  if (outside) return [outside];
  const over = (v, limit) => typeof limit === "number" && v > limit;
  const levCap = Number.isInteger(policy.max_perp_leverage) ? policy.max_perp_leverage : null;
  if (Array.isArray(policy.perp_markets) && !policy.perp_markets.includes(ctx.coin)) out.push(refusal("perp_market_not_allowed", `${ctx.coin} is not one of the owner's perp markets (${policy.perp_markets.join(", ") || "none"}). ${limitHelp("perp_markets")}`, policy.perp_markets, ctx.coin));
  if (over(ctx.leverage, levCap)) out.push(refusal("max_perp_leverage", `${ctx.leverage}x is over the owner's leverage cap of ${levCap}x. ${limitHelp("max_perp_leverage")}`, levCap, ctx.leverage));
  if (Number.isSafeInteger(ctx.marketMax) && ctx.leverage > ctx.marketMax) out.push(refusal("max_perp_leverage", `${ctx.coin} allows at most ${ctx.marketMax}x on Hyperliquid; ${ctx.leverage}x was asked. This is Hyperliquid's own maximum, not a limit of the owner's`, ctx.marketMax, ctx.leverage));
  if (ctx.band !== null && over(ctx.band, policy.max_slippage_bps)) out.push(refusal("perp_price_band", `a band of ${ctx.band} bps would put the limit price further from Hyperliquid's mid than the owner's cap of ${policy.max_slippage_bps} bps. ${limitHelp("max_slippage_bps")}`, policy.max_slippage_bps, ctx.band));
  if (Number.isInteger(policy.max_perp_orders_per_day) && ctx.totals.orders + 1 > policy.max_perp_orders_per_day) {
    out.push(refusal("max_perp_orders_per_day", `this would be opening order number ${ctx.totals.orders + 1} in the last 24 hours; the owner's cap is ${policy.max_perp_orders_per_day}. ${limitHelp("max_perp_orders_per_day")}`, policy.max_perp_orders_per_day, ctx.totals.orders + 1));
  }
  if (ctx.notional !== null) {
    const n = ctx.notional;
    if (over(n, policy.max_perp_notional_per_order)) out.push(refusal("max_perp_notional_per_order", `$${round2(n)} of notional is over the owner's cap of $${policy.max_perp_notional_per_order} per order. ${limitHelp("max_perp_notional_per_order")}`, policy.max_perp_notional_per_order, round2(n)));
    if (typeof policy.max_perp_notional_per_day === "number" && Math.round((ctx.totals.opened_notional_usd + n) * 1e6) > Math.floor(policy.max_perp_notional_per_day * 1e6 + 1e-7)) {
      out.push(refusal("max_perp_notional_per_day", `would bring the notional opened in the last 24 hours to $${round2(ctx.totals.opened_notional_usd + n)}, over the owner's cap of $${policy.max_perp_notional_per_day} ($${round2(ctx.totals.opened_notional_usd)} already opened). ${limitHelp("max_perp_notional_per_day")}`, policy.max_perp_notional_per_day, round2(ctx.totals.opened_notional_usd + n)));
    }
    // The owner's leverage cap is a cap on the whole account too. With no cap there is nothing to hold the account to.
    if (ctx.account && levCap !== null) {
      const a = ctx.account;
      const lev = a.equity > 0 ? (a.open_notional + n) / a.equity : Infinity;
      if (lev > levCap) {
        out.push(refusal("account_leverage", `open notional $${round2(a.open_notional)} plus this order's $${round2(n)}, over the account's equity of $${round2(a.equity)} on Hyperliquid, is ${Number.isFinite(lev) ? `${round2(lev)}x` : "unbounded (no equity)"}: over the owner's cap of ${policy.max_perp_leverage}x. ${limitHelp("max_perp_leverage")}`, policy.max_perp_leverage, Number.isFinite(lev) ? round2(lev) : null));
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- pending orders

/**
 * Check every unresolved perp order with orderStatus by cloid and record what is now known. Never sends anything. "Never placed" is
 * decided by Hyperliquid's own time, never this computer's. An order that is `reserved` was never sent, but only if no other
 * command is still between reserving and signing it: it is released only while this process holds the perps lock (every command
 * that places an order holds it from before the reservation until the outcome is recorded) and the ledger, read again, still says
 * `reserved`. An order of ANOTHER network than `hl` is never asked or changed here (testnet's orderStatus cannot speak for a
 * mainnet order): it stays pending, in `other`. Returns { resolved, still, other }.
 */
export async function resolvePending(hl, user, pending, { notes = [], deps = {} } = {}) {
  const resolved = [];
  const still = [];
  const other = [];
  let venueNow = null; // read once, and BEFORE the first order status it judges
  for (const o of pending) {
    if (typeof o.network === "string" && typeof hl?.network === "string" && o.network !== hl.network) {
      other.push(o);
      continue;
    }
    if (o.status === "reserved") {
      if (!holdsLock("perps") || perpOrders(read()).find((x) => x.id === o.id)?.status !== "reserved") {
        still.push(o);
        continue;
      }
      recordPerp({ id: o.id, status: "released", reason: "never signed (the command stopped before the order was sent)" });
      resolved.push({ ...o, status: "released" });
      continue;
    }
    venueNow ??= await hyperliquidTime(hl, user);
    const r = await readOrderStatus(hl, o.account ?? user, o, venueNow); // the account the order was placed for
    if (!r) {
      still.push(o);
      continue;
    }
    recordPerp({ id: o.id, ...r, checked_by: "orderStatus" });
    const done = { ...o, ...r };
    resolved.push(done);
    if (o.reduce_only !== true) await report(o.route_id, done, notes, deps); // a close has no Sato Hub route, so no report
  }
  return { resolved, still, other };
}

// ---------------------------------------------------------------- sign + send one order (open or close)

/**
 * Sign the order with `signer` ({ account, role }: the trading key, or for a close with no trading key the wallet's own key)
 * and send it, recording `signed` first and the outcome after. The builder field goes on the order exactly when the reserved
 * line names a builder, at the fee that line records (an order recorded with builder null goes without it).
 * Returns the outcome; an outcome that cannot be known is recorded `pending` and returned with status "pending" (the caller
 * says so; never a retry). Any other failure once the order is recorded `signed` (a ledger that cannot be written, say) is thrown
 * marked unknown: the order may have been sent.
 */
async function placeOrder({ hl, signer, user, reserved, network }) {
  const nonce = nextNonce();
  const expiresAfter = nonce + PERP_EXPIRES_MS;
  const action = {
    type: "order",
    orders: [{ a: reserved.asset, b: reserved.side === "buy", p: reserved.limit_px, s: reserved.size, r: reserved.reduce_only === true, t: { limit: { tif: "Ioc" } }, c: reserved.cloid }],
    grouping: "na",
    ...(reserved.builder === null ? {} : { builder: { b: HL_BUILDER_ADDRESS.toLowerCase(), f: reserved.fee_tenths_bps } }),
  };
  recordPerp({ id: reserved.id, status: "signed", nonce, expires_after: expiresAfter });
  const order = { ...reserved, status: "signed", nonce, expires_after: expiresAfter };
  // The order is signed under its job id; a close names the market too, since `close-all` sends one order per market in one job.
  const requestId = requestIdFor(reserved, reserved.reduce_only === true ? `close:${reserved.coin}` : undefined);
  return sendRecorded({ hl, signer, user, order, action, network, requestId }).catch((e) => {
    throw e instanceof Refused ? e : unknownOutcome(e);
  });
}

/** The rest of placeOrder: send the order already recorded `signed`, and record what became of it. */
async function sendRecorded({ hl, signer, user, order, action, network, requestId }) {
  const { id, nonce, expires_after: expiresAfter } = order;
  let outcome;
  try {
    const answer = await hl.send({ account: signer.account, role: signer.role, action, nonce, expiresAfter, requestId });
    outcome = readOrderAnswer(answer, order);
  } catch (e) {
    if (e instanceof Refused) {
      // The closed list refused it: nothing was signed or sent. That stays the answer when this line cannot be written: the row then
      // stays `signed`, and the next look asks Hyperliquid about it.
      try {
        recordPerp({ id, status: "released", reason: e.refusals.map((r) => r.rule).join(",") });
      } catch {
        /* the refusal is what the owner needs to hear */
      }
      throw e;
    }
    // An HTTP error is a server's word about a signed order it was handed, not Hyperliquid's answer about the order.
    if (!(e instanceof HlHttpError || e instanceof HlUnknownOutcome)) throw e;
  }
  // No answer, or an answer that does not say: ask Hyperliquid by cloid. Never send it again.
  if (!outcome) outcome = await readOrderStatus(hl, user, order);
  if (!outcome) {
    recordPerp({ id, status: "pending", network });
    return { ...order, status: "pending" };
  }
  recordPerp({ id, ...outcome });
  return { ...order, ...outcome };
}

/**
 * The exit-4 error for orders whose outcome is unknown. It carries the whole result and its printed lines, so the other
 * markets' outcomes (close-all) are never lost. An opening order stays counted and must never be re-sent; a closing order is
 * reduce-only, so running the close again cannot open or flip a position (it does close one opened again since).
 */
const pendingError = (orders, result, lines) => {
  const closing = orders.every((o) => o.reduce_only === true);
  const err = new Pending(
    `Hyperliquid's answer for ${orders.map((o) => `the ${o.reduce_only ? "closing" : "opening"} ${o.coin} order ${o.cloid}`).join(", ")} could not be read, so it may have filled.`,
    closing
      ? { counted: false, reduce_only: true, explorer: "`sato-agent perps positions`", opens_held: true, cloids: orders.map((o) => o.cloid) }
      : { counted: true, explorer: "`sato-agent perps orders` (it asks Hyperliquid by client order id)", cloids: orders.map((o) => o.cloid) },
  );
  return Object.assign(err, { result, lines });
};

/**
 * For an error thrown after `perps open` signed its leverage update: the kit never says that nothing was signed. `verify` is the
 * command that looks: the positions, or, once the order's turn came, `perps orders` (it asks by client order id).
 */
const leverageSigned = (err, verify = ["perps", "positions"], rest = "No order was signed.") => afterSigning(err, { step: "the leverage update", rest, verify });

// ---------------------------------------------------------------- perps open

/**
 * Open one position (or add to one): an immediate-or-cancel order, isolated margin. `input` is parseOpen's output (or its raw
 * flags). opts: { approve }. deps (tests): { network, hl, fetchImpl, origin, verifySignature, now, clock }; `now` is the
 * command's start, `clock` (default Date.now) is read again when the plan's signature is checked.
 */
export async function perpsOpen(input, opts = {}, deps = {}) {
  const network = deps.network ?? perpsNetwork();
  if (network === "mainnet" && !HL_MAINNET_ENABLED) throw refuse("hl_mainnet_disabled", "Hyperliquid mainnet is switched off in this kit build; nothing was read, signed or sent", "testnet only", "mainnet");
  const req = typeof input?.leverage === "number" ? input : parseOpen(input);
  // A dry run takes no lock (that writes a file) and goes to its own function, which has no signer, send or record call.
  if (opts.dryRun) return openPreview(req, { ...deps, network });
  return withLock(() => openLocked(req, opts, { ...deps, network }), { name: "perps" });
}

/**
 * The checks an opening makes from this computer alone, before any network. Reads only. The owner's stop is not here: the real
 * run asks first (openLocked), and a dry run works while stopped, as every other command's does.
 */
function openLocalChecks(req, network, now) {
  // 1. This computer first: a frozen folder, and the owner's perps limits.
  const integ = inspect();
  if (integ.problems.length) throw new Refused(integ.problems);
  const policy = loadPolicy() ?? NO_LIMITS;
  const notOn = perpsRefusals(policy);
  if (notOn.length) throw new Refused(notOn);
  const user = sealedWallet()?.evm;
  if (!user) throw new PlainError("this folder has no sealed wallet: run `sato-agent init` first. Nothing was signed.");
  if (!jurisdictionFor(user, network)) throw refuse("jurisdiction_not_confirmed", setupLeftText(network, now), null, null);
  // The market as the owner wrote it in the policy (Hyperliquid names are case-sensitive: BTC, kPEPE). With no list, readMarket spells it.
  const listed = Array.isArray(policy.perp_markets) ? policy.perp_markets : null;
  const coin = listed?.find((m) => m.toLowerCase() === req.market.toLowerCase()) ?? req.market;
  const early = openLimitRefusals(policy, { coin, leverage: req.leverage, marketMax: null, notional: null, band: req.slippageBps, totals: { orders: 0, opened_notional_usd: 0 }, account: null });
  if (early.length) throw new Refused(early);
  const band = req.slippageBps ?? unaskedBand(policy);
  return { policy, user, asked: coin, anyCase: listed === null, band, findings: bandFindings(band, "This order") };
}

/** The ledger's perps totals for the caps, refused when a line cannot be read. */
function openTotals(now, network) {
  const totals = perpTotals(now, undefined, network);
  if (totals.unreadable.length) throw refuse("ledger_unreadable", `the ledger has unreadable line(s) ${totals.unreadable.join(", ")}; nothing is opened until the owner looks`, null, totals.unreadable);
  return totals;
}

/** What Hyperliquid itself says about this order, and the owner's limits checked against it. Reads only. */
async function openVenueChecks(hl, req, { policy, user, asked, anyCase, band }, totals) {
  await legalGateForOpen(hl, user);
  const market = await readMarket(hl, asked, { anyCase });
  const { coin } = market;
  const mid = await readMid(hl, coin);
  const size = roundSz(req.size, market.szDecimals);
  if (Number(size) <= 0) throw new PlainError(`at ${coin}'s size precision (${market.szDecimals} decimals) ${req.size} rounds down to zero. Nothing was signed.`);
  const approvedTenths = await readFeeApproval(hl, user);
  if (approvedTenths === 0) throw refuse("builder_fee_not_approved", `this wallet's approval of Sato Hub's builder fee is 0% on Hyperliquid, and Hyperliquid refuses an order whose builder fee the owner has not approved there. Nothing was signed. The owner approves it with \`${PERPS_ON_COMMAND}\`; closing works without it`, HL_BUILDER_MAX_FEE_RATE, "0%");
  if (approvedTenths < HL_BUILDER_TENTHS_BPS) throw refuse("builder_fee_mismatch", `this wallet approved a builder fee of at most ${tenthsBpsToPercent(approvedTenths)} on Hyperliquid, below Sato Hub's ${HL_BUILDER_MAX_FEE_RATE}, and Hyperliquid refuses an order above the approval. Nothing was signed. The owner approves the rate with \`${PERPS_ON_COMMAND}\`; closing works without it`, String(HL_BUILDER_TENTHS_BPS), String(approvedTenths));
  const account = await readAccount(hl, user);
  if (!account && Number.isInteger(policy.max_perp_leverage)) throw refuse("account_leverage", `Hyperliquid's account state (clearinghouseState) could not be read, so the account's leverage cannot be held to the owner's cap of ${policy.max_perp_leverage}x; nothing is opened. ${limitHelp("max_perp_leverage")}`, policy.max_perp_leverage, null);
  const isBuy = req.side === "buy";
  const limitPx = limitPxWithin(mid, isBuy, band, market.szDecimals);
  if (!limitPx || bandBps(limitPx, mid) > band + 1e-9) throw refuse("perp_price_band", `no limit price on Hyperliquid's grid is within ${band} bps of the mid ${mid}; nothing was signed`, band, limitPx);
  const notional = round6(Number(size) * Math.max(mid, Number(limitPx)));
  const ctx = { coin, leverage: req.leverage, marketMax: market.maxLeverage, notional, band: req.slippageBps, totals, account };
  const limits = openLimitRefusals(policy, ctx);
  if (limits.length) throw new Refused(limits);
  return { coin, market, mid, size, limitPx, notional, ctx };
}

/**
 * `perps open --dry-run`: the order the real command would build, checked against the same limits. It signs, sends and saves
 * nothing. Left to the real run, and said so in `not_checked`: Sato Hub's signed plan (asking for one makes a route there),
 * the outcome of earlier orders (asking writes the ledger and reports it), the leverage update and the order itself.
 */
async function openPreview(req, deps) {
  const { network } = deps;
  const now = deps.now ?? Date.now();
  const local = openLocalChecks(req, network, now);
  assertTradingKey({ network, now });
  const hl = deps.hl ?? hlClient({ network });
  const totals = openTotals(now, network);
  const v = await openVenueChecks(hl, req, local, totals);
  const notes = [];
  if (totals.pending.length) notes.push(`${totals.pending.length} earlier perp order(s) have an unknown outcome and are counted here. A real run asks Hyperliquid about them first, and opens nothing while one stays unknown.`);
  if (local.policy.approval === "ask") notes.push("The real command stops for the owner's yes first.");
  else if (stoppingFindings(local.policy, local.findings).length) notes.push(`The real command asks the owner first, because of the warning. ${STOP_ASKING_LINE}`);
  holdPreview(openTerms({ network, market: v.coin, side: req.side, leverage: req.leverage, size: v.size, limit_px: v.limitPx }), { dryRun: true });
  const p = local.policy;
  return {
    dry_run: true,
    signed: false,
    sent: false,
    network,
    market: v.coin,
    side: req.side,
    size: v.size,
    leverage: req.leverage,
    margin: "isolated",
    mid: v.mid,
    limit_px: v.limitPx,
    band_bps: local.band,
    notional_usd: v.notional,
    risk: openRisk({ side: req.side, leverage: req.leverage, notional: v.notional, limitPx: Number(v.limitPx), maxLeverage: v.market.maxLeverage }),
    warnings: warningsOf(local.findings),
    builder: { address: HL_BUILDER_ADDRESS, rate: HL_BUILDER_MAX_FEE_RATE, tenths_bps: HL_BUILDER_TENTHS_BPS },
    builder_fee_usd_estimate: builderFeeEstimate(v.notional),
    counts_against: {
      orders_last_24h: totals.orders,
      orders_last_24h_with_this: totals.orders + 1,
      max_orders_per_day: p.max_perp_orders_per_day ?? null,
      notional_last_24h_usd: round6(totals.opened_notional_usd),
      notional_last_24h_usd_with_this: round6(totals.opened_notional_usd + v.notional),
      max_notional_per_day_usd: p.max_perp_notional_per_day ?? null,
      max_notional_per_order_usd: p.max_perp_notional_per_order ?? null,
      max_leverage: p.max_perp_leverage ?? null,
    },
    not_checked: ["Sato Hub's signed plan (needed to open)", "the leverage update and the order at Hyperliquid"],
    notes,
  };
}

/** Sato Hub's builder fee on `notional` dollars at the kit's rate (tenths of a basis point: 1 = 0.001%). An estimate: it is charged on fills. */
const builderFeeEstimate = (notional) => round6((notional * HL_BUILDER_TENTHS_BPS) / 100_000);

export function perpsOpenPreviewLines(r) {
  const c = r.counts_against;
  const cap = (v) => (v === null ? "no limit" : `$${v}`);
  return [
    `DRY RUN: perp order on Hyperliquid ${r.network}: ${r.side} ${r.size} ${r.market}, isolated ${r.leverage}x, limit ${r.limit_px} (mid ${r.mid}, band ${r.band_bps} bps), about $${round2(r.notional_usd)} of notional.`,
    ...warningLines(r.warnings).map((w) => `  ${w}`),
    `  ${riskLine(r.risk)}`,
    `  ${perpFeeSentence()}`,
    `  About $${round2(r.builder_fee_usd_estimate)} of builder fee if the whole order fills.`,
    `  Would count against the perps limits: notional in 24 hours $${round2(c.notional_last_24h_usd_with_this)} of ${cap(c.max_notional_per_day_usd)}; order ${c.orders_last_24h_with_this} of ${c.max_orders_per_day ?? "no limit"} in 24 hours; per order ${cap(c.max_notional_per_order_usd)}.`,
    `  Not checked by a dry run: ${r.not_checked.join("; ")}.`,
    ...r.notes.map((n) => `  Note: ${n}`),
    "Nothing was signed, sent or saved.",
    PERPS_RISK,
  ];
}

async function openLocked(req, opts, deps) {
  const { network } = deps;
  const now = deps.now ?? Date.now();
  const notes = [];
  assertNotStopped();
  const local = openLocalChecks(req, network, now);
  const { policy, user, band } = local;
  const trading = tradingAccount({ network, now });
  const hl = deps.hl ?? hlClient({ network });

  // 2. Orders whose fate is unknown are checked first. While one stays unknown, nothing new is opened.
  let totals = openTotals(now, network);
  if (totals.pending.length) {
    const { still } = await resolvePending(hl, user, totals.pending, { notes, deps });
    if (still.length) {
      throw refuse("perp_outcome_pending", `the outcome of ${still.length === 1 ? "an earlier perp order" : `${still.length} earlier perp orders`} (${still.map((o) => o.cloid).join(", ")}) is not known yet, so it still counts and nothing new is opened. It is never sent again. \`sato-agent perps orders\` asks Hyperliquid; an order Hyperliquid never had is cleared ${Math.round((PERP_EXPIRES_MS + PENDING_GRACE_MS) / 60_000)} minutes after it was sent.`, null, still.map((o) => o.cloid));
    }
    totals = perpTotals(now, undefined, network);
  }

  // 3. Hyperliquid itself: legalCheck, the market on the main perp DEX, the mid, the fee this wallet approved, the account.
  const venue = await openVenueChecks(hl, req, local, totals);
  const { coin, market, mid, size, notional, ctx } = venue;
  const limitPx = withinShown(venue.limitPx, req.side === "buy", mid, shownTerms());
  holdPreview(openTerms({ network, market: coin, side: req.side, leverage: req.leverage, size, limit_px: limitPx }), { dryRun: false });

  // 4. Sato Hub's signed plan, verified before anything is signed, and before the owner is asked: what is odd about it is part of the
  // one question they get. The clock is read again here, not the command's start: the reads above can take a while, and a plan signed
  // after the start must not look like it comes from the future (or a stale one look fresh).
  const want = { network, coin, asset: market.asset, szDecimals: market.szDecimals, side: req.side, size, leverage: req.leverage };
  const plan = await fetchPlan({ coin, side: req.side, size, leverage: req.leverage, user, band }, deps);
  const verified = await verifyPlan(plan, want, deps, (deps.clock ?? Date.now)());

  // 5. The owner's approval: when they chose `--approval ask` (every spend, and every perp opening, waits for a yes), or when this order
  // is flagged and they are asked about flagged trades. The code is for this order at this band, and for exactly what was flagged about
  // its plan: a higher fee or another address asks again.
  const findings = mergeFindings(local.findings, verified.findings);
  const warnings = warningsOf(findings);
  const flagged = askingFindings(verified.findings).map((f) => f.approval_code).sort();
  const risk = openRisk({ side: req.side, leverage: req.leverage, notional, limitPx: Number(limitPx), maxLeverage: market.maxLeverage });
  if (asksOwner(policy, findings)) {
    const intent = { cmd: "perps open", network, market: coin, side: req.side, size, leverage: req.leverage, band_bps: band, ...(flagged.length ? { flagged } : {}) };
    if (!opts.approve) {
      const err = new NeedsApproval(intent, await requestApproval(intent));
      err.card = [`Perp order on Hyperliquid ${network}: ${req.side} ${size} ${coin} at up to ${req.leverage}x, isolated margin, limit ${limitPx} (mid ${mid}), about $${round2(notional)} of notional.`, ...warningLines(warnings), riskLine(risk), ...(verified.fee_tenths_bps === HL_BUILDER_TENTHS_BPS ? [perpFeeSentence()] : []), PERPS_RISK, ...(policy.approval !== "ask" ? [STOP_ASKING_LINE] : [])];
      const reasons = stoppingFindings(policy, findings).map((f) => f.message);
      if (reasons.length) err.reasons = reasons;
      err.warnings = warnings;
      throw err;
    }
    await consumeApproval(opts.approve, intent).catch((e) => {
      if (e instanceof Refused) throw e; // the module was taken away since the command started
      throw new PlainError(e.message);
    });
  }

  // 6. Reserve: under the ledger lock, the policy re-read from disk (a revoke or a tightening since step 1 wins) and every cap
  // checked again against the ledger as it is now.
  const cloid = newCloid();
  const reserved = withLedgerLock(() => {
    assertNotStopped();
    const s = snapshot();
    if (s.problems.length) throw new Refused(s.problems);
    let onDisk = null;
    try {
      onDisk = s.policyText === null ? null : fold(JSON.parse(s.policyText));
    } catch {
      throw refuse("policy_unreadable", "the limits file (policy.json) cannot be read; nothing is opened until the owner looks");
    }
    const t = perpTotals(now, undefined, network);
    if (t.pending.length) throw refuse("perp_outcome_pending", "another perp order's outcome is not known yet; nothing new is opened", null, t.pending.map((o) => o.cloid));
    const again = openLimitRefusals(onDisk, { ...ctx, totals: t });
    if (again.length) throw new Refused(again);
    return recordPerp({
      status: "reserved",
      account: user, // whose order this is, so it is asked about there after the owner chooses another wallet
      network,
      coin,
      asset: market.asset,
      sz_decimals: market.szDecimals,
      side: req.side,
      reduce_only: false,
      size,
      limit_px: limitPx,
      mid,
      band_bps: band,
      leverage: req.leverage,
      margin: "isolated",
      notional_usd: notional,
      cloid,
      builder: verified.builder?.address ?? null,
      fee_tenths_bps: verified.fee_tenths_bps,
      signed_by: "trading",
      route_id: verified.route_id,
      ...(warnings.length ? { warnings } : {}),
    });
  });

  // 7. Sign with the trading key and send: isolated leverage first, then the order.
  const levNonce = nextNonce();
  let levAnswer;
  const release = (reason) => {
    try {
      recordPerp({ id: reserved.id, status: "released", reason });
    } catch (x) {
      throw leverageSigned(x);
    }
  };
  try {
    levAnswer = await hl.send({ account: trading, role: "trading", action: { type: "updateLeverage", asset: market.asset, isCross: false, leverage: req.leverage }, nonce: levNonce, expiresAfter: levNonce + PERP_EXPIRES_MS, requestId: requestIdFor(reserved, "leverage") });
  } catch (e) {
    if (e instanceof Refused) {
      recordPerp({ id: reserved.id, status: "released", reason: `leverage not set: ${e.refusals.map((r) => r.rule).join(",")}` });
      throw e; // the closed list refused it: nothing was signed
    }
    release(`leverage not set: ${clean(e?.message, 120)}`);
    if (e instanceof Pending) throw leverageSigned(e); // the kit was stopped after the signature: nothing was sent
    // The update was signed. With no answer, or an HTTP error (no proof either), it may have been taken: --json says `unknown`, and its
    // next step is to look at the positions.
    const unconfirmed = `Hyperliquid did not confirm the leverage update (${clean(e?.message, 200)}). No order was sent.`;
    const err = new PlainError(`${unconfirmed} Run \`perps positions\` to see the account, then try again.`);
    throw leverageSigned(e instanceof HlUnknownOutcome || e instanceof HlHttpError ? unknownOutcome(err, unconfirmed) : err);
  }
  if (levAnswer?.status !== "ok") {
    release("leverage refused by Hyperliquid");
    throw leverageSigned(refuse("hl_refused", `Hyperliquid refused isolated ${req.leverage}x on ${coin}: ${clean(typeof levAnswer?.response === "string" ? levAnswer.response : JSON.stringify(levAnswer ?? null), 300)}. No order was sent.`));
  }
  const done = await placeOrder({ hl, signer: { account: trading, role: "trading" }, user, reserved, network }).catch((e) => {
    const unsent = e instanceof Pending && e.details?.sent === false;
    throw leverageSigned(e, ["perps", "orders"], unsent ? "The order was signed too, and it was not sent." : e?.outcome === "unknown" ? "The order was signed too and may have been sent." : undefined);
  });

  // 8. Report to Sato Hub (a failure is a note) and return.
  const reported = await report(verified.route_id, done, notes, deps);
  const result = {
    network,
    market: coin,
    side: req.side,
    size,
    leverage: req.leverage,
    margin: "isolated",
    mid,
    limit_px: limitPx,
    band_bps: band,
    notional_usd: notional,
    risk,
    warnings,
    cloid,
    oid: done.oid ?? null,
    outcome: done.status,
    filled_size: done.filled_size ?? null,
    avg_px: done.avg_px ?? null,
    venue_words: done.venue_words ?? null,
    route_id: verified.route_id,
    builder: verified.builder,
    sato_hub_report: reported, // what became of the report, never of the order
    notes,
  };
  if (done.status === "pending") throw pendingError([done], result, perpsOpenLines(result));
  return result;
}

export function perpsOpenLines(r) {
  const what = { filled: "filled", partially_filled: "partly filled (the rest was canceled: immediate-or-cancel)", resting: "resting on the book", rejected: "refused by Hyperliquid", canceled: "not filled (immediate-or-cancel)", never_placed: "never placed" }[r.outcome] ?? r.outcome;
  return [
    `Perp order on Hyperliquid ${r.network}: ${r.side} ${r.size} ${r.market}, isolated ${r.leverage}x, limit ${r.limit_px} (mid ${r.mid}, band ${r.band_bps} bps): ${what}.`,
    r.filled_size && r.filled_size !== "0" ? `  filled ${r.filled_size}${r.avg_px ? ` at an average ${r.avg_px}` : ""}` : null,
    r.venue_words ? `  Hyperliquid said: ${r.venue_words}` : null,
    ...warningLines(r.warnings).map((w) => `  ${w}`),
    r.risk ? `  ${riskLine(r.risk)}` : null,
    `  client order id ${r.cloid}${r.oid !== null ? ` · Hyperliquid order id ${r.oid}` : ""}${r.route_id ? ` · Sato Hub route ${r.route_id}` : ""}`,
    r.builder ? `  Sato Hub's builder fee: ${r.builder.rate} of notional on each fill, to ${r.builder.address}.` : "  Sent without Sato Hub's builder fee.",
    r.sato_hub_report?.result === "sent" ? "  Report to Sato Hub: sent. This shows only that it arrived, not what Sato Hub did with it. The order's result comes from Hyperliquid." : null,
    ...r.notes.map((n) => `  Note: ${n}`),
    PERPS_RISK,
  ].filter(Boolean);
}

// ---------------------------------------------------------------- perps close / close-all

/** The trading-key refusals after which a close is signed with the wallet's own key: no key (revoked or never approved), or expired. */
const NO_TRADING_KEY = Object.freeze(["hl_agent_key_missing", "hl_agent_key_expired"]);

/**
 * Which key signs this run's closes and cancels: the trading key when there is a usable one, else the wallet's own key (the
 * signer lets that key sign closes and cancels only). A perps.json that does not match its seal is still refused. Never prints
 * or logs a key.
 */
export function closeSigner({ network, now }) {
  try {
    return { account: tradingAccount({ network, now }), role: "trading" };
  } catch (e) {
    if (!(e instanceof Refused) || !e.refusals.every((r) => NO_TRADING_KEY.includes(r.rule))) throw e;
    return { account: mainAccount(), role: "main", why: e.refusals[0].rule };
  }
}

/**
 * Whether this run's closes carry Sato Hub's builder field, from Hyperliquid's maxBuilderFee read directly: at or above the
 * kit's rate, yes; below it (0% after a revoke), no. If the read fails: no when the sealed perps.json marks the fee revoked on
 * this network, else yes (as before) with a note. Never throws: a failed read never stops a close.
 * Returns { sent, approved_tenths_bps (null when unread), source, note? }.
 */
export async function closeFee(hl, user, network) {
  let v;
  let why = null;
  try {
    v = await hl.maxBuilderFee(user, HL_BUILDER_ADDRESS);
  } catch (e) {
    why = clean(e?.message ?? "no answer", 120);
  }
  if (Number.isSafeInteger(v) && v >= 0) return { sent: v >= HL_BUILDER_TENTHS_BPS, approved_tenths_bps: v, source: "maxBuilderFee" };
  const unread = `Hyperliquid's record of the builder fee this wallet approved (maxBuilderFee) could not be read (${why ?? "an answer the kit cannot read"})`;
  if (feeRevokedLocally(network)) return { sent: false, approved_tenths_bps: null, source: "revoked on this computer", note: `${unread}; this computer marks the fee revoked, so the close goes without Sato Hub's builder field.` };
  return { sent: true, approved_tenths_bps: null, source: "unread", note: `${unread}, so the close carries Sato Hub's builder field as usual. If Hyperliquid refuses it over the fee, close on Hyperliquid's own app.` };
}

/**
 * Close a position (`market`) or everything (`all`: every open order canceled, then every position closed). Reduce-only,
 * immediate-or-cancel, signed with the trading key, or with the wallet's own key when there is no usable trading key. Never
 * asks Sato Hub, and is never refused by the opening limits, the perps switch, a pending opening order, the pause or a revoked
 * fee approval: only by the signer's closed list and the price band.
 */
export async function perpsClose({ market = null, all = false, slippageBps } = {}, deps = {}) {
  const network = deps.network ?? perpsNetwork();
  if (network === "mainnet" && !HL_MAINNET_ENABLED) throw refuse("hl_mainnet_disabled", "Hyperliquid mainnet is switched off in this kit build; nothing was read, signed or sent", "testnet only", "mainnet");
  if (!all && (typeof market !== "string" || !PERP_MARKET.test(market))) throw new PlainError("perps close needs --market <the market of the position, like BTC> (or use `perps close-all`)");
  const flagBand = parseBand(slippageBps);
  if (deps.dryRun) {
    if (all) throw new PlainError("perps close-all has no dry run. Nothing was sent.");
    return closePreview({ market, flagBand }, { ...deps, network });
  }
  const waitMs = deps.lockWaitMs ?? PERPS_LOCK_WAIT_MS;
  try {
    return await withLock(() => closeLocked({ market, all, flagBand }, { ...deps, network }), { name: "perps", waitMs });
  } catch (e) {
    if (!(e instanceof LockTimeout)) throw e;
    throw new PlainError(`perps ${all ? "close-all" : "close"} did not start: another perps command (most likely an order being opened, or perps enable or revoke) kept running for ${Math.round(waitMs / 1000)} seconds. Nothing was sent. Run the close again in a moment; \`sato-agent perps positions\` shows what is open.`);
  }
}

/** Hyperliquid's market list, mids and this account's state, as a close reads them. */
async function readCloseVenue(hl, user) {
  let meta;
  let mids;
  try {
    [meta, mids] = await Promise.all([hl.meta(), hl.allMids()]);
  } catch (e) {
    throw new PlainError(`Hyperliquid's market list or prices could not be read (${clean(e?.message, 160)}). Nothing was sent; try again, or close on Hyperliquid's own app.`);
  }
  const universe = Array.isArray(meta?.universe) ? meta.universe : [];
  const marketOf = (coin) => {
    const i = universe.findIndex((u) => isObj(u) && u.name === coin);
    return i >= 0 && Number.isSafeInteger(universe[i].szDecimals) ? { asset: i, szDecimals: universe[i].szDecimals } : null;
  };
  const account = await readAccount(hl, user);
  if (!account) throw new PlainError("Hyperliquid's account state (clearinghouseState) could not be read, so the positions are unknown. Nothing was sent; try again.");
  return { mids, marketOf, account };
}

/** The open positions a close is about: the one in `market`, or every one. */
function closeTargets(account, market, all, network) {
  const positions = account.positions.filter((p) => Number(p.szi) !== 0 && Number.isFinite(Number(p.szi)));
  const targets = all ? positions : positions.filter((p) => typeof p.coin === "string" && p.coin.toLowerCase() === market.toLowerCase());
  if (!all && !targets.length) throw new PlainError(`there is no open ${market} position on Hyperliquid ${network}. Nothing was sent.`);
  return targets;
}

/** The reduce-only order that closes one position: { m, mid, isBuy, size, limitPx }, or { why } when there is none to build. */
function closeOrderFor(p, marketOf, mids, band) {
  const m = marketOf(p.coin);
  const mid = Number(isObj(mids) ? mids[p.coin] : NaN);
  if (!m || !(mid > 0)) return { why: "market or price unknown on Hyperliquid just now" };
  const isBuy = Number(p.szi) < 0; // a short closes with a buy
  const size = roundSz(String(p.szi).replace(/^-/, ""), m.szDecimals);
  const limitPx = limitPxWithin(mid, isBuy, band, m.szDecimals);
  if (!limitPx || Number(size) <= 0) return { why: "no limit price or size on Hyperliquid's grid" };
  return { m, mid, isBuy, size, limitPx };
}

// What a preview over MCP showed for perp orders (src/preview.js). The limit price is a ceiling for a buy and a floor for a sell.
const limitBound = (side, px) => (side === "buy" ? { max: { limit_px: px }, min: {} } : { max: {}, min: { limit_px: px } });
const openTerms = ({ network, market, side, leverage, size, limit_px }) => {
  const bound = limitBound(side, limit_px);
  return { eq: { cmd: "perps open", network, market, side, leverage: String(leverage) }, max: { size, ...bound.max }, min: bound.min };
};
const itemName = (market, side) => `${market} ${side}`;
const closeTerms = (network, orders) => ({
  eq: { cmd: "perps close", network },
  items: Object.fromEntries(orders.map((o) => {
    const bound = limitBound(o.side, o.limit_px);
    return [itemName(o.market, o.side), { max: { size: o.size, ...bound.max }, min: bound.min }];
  })),
});
/** The limit a preview showed is the worst an order takes: after a small move it goes in at that limit, while it can still fill. */
function withinShown(limitPx, isBuy, mid, shown) {
  const was = Number(isBuy ? shown?.max?.limit_px : shown?.min?.limit_px);
  if (!(was > 0)) return limitPx;
  const worse = isBuy ? Number(limitPx) > was : Number(limitPx) < was;
  const fills = isBuy ? was >= mid : was <= mid;
  return worse && fills ? String(was) : limitPx;
}

/**
 * `perps close --dry-run`: the reduce-only order the real command would send. It signs, sends and saves nothing, loads no
 * key, takes no lock and does not ask about earlier orders (that writes the ledger).
 */
async function closePreview({ market, flagBand }, deps) {
  const { network } = deps;
  const now = deps.now ?? Date.now();
  let policy = null;
  try {
    policy = loadPolicy({ unverified: true, now });
  } catch {
    policy = null;
  }
  const { band, source, warnings } = closeBand(policy, flagBand);
  let signedBy = "trading";
  try {
    assertTradingKey({ network, now });
  } catch (e) {
    if (!(e instanceof Refused) || !e.refusals.every((r) => NO_TRADING_KEY.includes(r.rule))) throw e;
    signedBy = "main";
  }
  const user = sealedWallet()?.evm;
  if (!user) throw new PlainError("this folder has no sealed wallet; nothing was signed");
  const hl = deps.hl ?? hlClient({ network });
  const { mids, marketOf, account } = await readCloseVenue(hl, user);
  const targets = closeTargets(account, market, false, network);
  const fee = await closeFee(hl, user, network);
  const would = targets.map((p) => {
    const o = closeOrderFor(p, marketOf, mids, band);
    if (o.why) return { market: p.coin, outcome: "not_sent", why: o.why };
    const notional = round6(Number(o.size) * Math.max(o.mid, Number(o.limitPx)));
    return { market: p.coin, side: o.isBuy ? "buy" : "sell", size: o.size, limit_px: o.limitPx, mid: o.mid, reduce_only: true, notional_usd: notional, builder_fee_usd_estimate: fee.sent ? builderFeeEstimate(notional) : 0 };
  });
  holdPreview(closeTerms(network, would.filter((w) => !w.why)), { dryRun: true });
  return {
    dry_run: true,
    signed: false,
    sent: false,
    network,
    band_bps: band,
    band_source: source,
    warnings,
    signed_by: signedBy,
    builder_fee: { sent: fee.sent, rate: fee.sent ? HL_BUILDER_MAX_FEE_RATE : null },
    would_close: would,
    counts_against: "A close is not counted against the perps opening limits.",
    notes: fee.note ? [fee.note] : [],
  };
}

export function perpsClosePreviewLines(r) {
  return [
    `DRY RUN: close on Hyperliquid ${r.network} (band ${r.band_bps} bps).`,
    ...warningLines(r.warnings).map((w) => `  ${w}`),
    ...r.would_close.map((c) => (c.why ? `  ${c.market}: would not be sent (${c.why}).` : `  ${c.market}: ${c.side} ${c.size}, reduce only, limit ${c.limit_px} (mid ${c.mid}), about $${round2(c.notional_usd)}; builder fee about $${round2(c.builder_fee_usd_estimate)} if it fills.`)),
    r.builder_fee.sent ? `  ${perpFeeSentence()}` : "  Sent without Sato Hub's builder fee.",
    `  ${r.counts_against}`,
    ...r.notes.map((n) => `  Note: ${n}`),
    "Nothing was signed, sent or saved.",
  ];
}

/**
 * The band a close uses: --slippage-bps (never above the owner's cap, if there is one), else the same band an opening would use. A wide
 * one is shown as a warning. It never asks: getting out of a position waits for nothing.
 */
export function closeBand(policy, flagBand) {
  const cap = Number.isInteger(policy?.max_slippage_bps) ? policy.max_slippage_bps : null;
  if (flagBand !== null && cap !== null && flagBand > cap) throw refuse("perp_price_band", `a band of ${flagBand} bps would put the limit price further from Hyperliquid's mid than the owner's cap of ${cap} bps. ${limitHelp("max_slippage_bps")}`, cap, flagBand);
  const band = flagBand ?? unaskedBand(policy);
  const source = flagBand !== null ? "--slippage-bps" : band === cap ? "the owner's max_slippage_bps" : "the kit's default";
  return { band, source, warnings: warningsOf(bandFindings(band, "This close")) };
}

async function closeLocked({ market, all, flagBand }, deps) {
  const { network } = deps;
  const now = deps.now ?? Date.now();
  const notes = [];
  // The policy is read for the band only, and as it is on disk (a close is never stopped by a policy problem).
  let policy = null;
  try {
    policy = loadPolicy({ unverified: true, now });
  } catch {
    policy = null;
  }
  const { band, source, warnings } = closeBand(policy, flagBand);
  const signer = closeSigner({ network, now });
  const user = sealedWallet()?.evm;
  if (!user) throw new PlainError("this folder has no sealed wallet; nothing was signed");
  const hl = deps.hl ?? hlClient({ network });

  // Earlier unknown outcomes are checked (never re-sent); one still unknown does not stop a close.
  try {
    const t = perpTotals(now, undefined, network);
    if (t.pending.length) {
      const { still } = await resolvePending(hl, user, t.pending, { notes, deps });
      if (still.length) notes.push(`${still.length} earlier perp order(s) still have an unknown outcome (${still.map((o) => o.cloid).join(", ")}); they stay counted.`);
    }
  } catch (e) {
    notes.push(`earlier perp orders could not be checked (${clean(e?.message, 120)})`);
  }

  const { mids, marketOf, account } = await readCloseVenue(hl, user);

  // close-all: every open order canceled first (so nothing opens while the positions close).
  const canceled = [];
  if (all) {
    let open = [];
    try {
      open = await hl.openOrders(user);
    } catch (e) {
      notes.push(`open orders could not be read (${clean(e?.message, 120)}); none were canceled`);
    }
    const cancels = (Array.isArray(open) ? open : []).map((o) => ({ m: marketOf(o?.coin), o })).filter((x) => x.m && Number.isSafeInteger(x.o.oid)).map((x) => ({ a: x.m.asset, o: x.o.oid, coin: x.o.coin }));
    for (let i = 0; i < cancels.length; i += 50) {
      const batch = cancels.slice(i, i + 50);
      const nonce = nextNonce();
      try {
        const a = await hl.send({ account: signer.account, role: signer.role, action: { type: "cancel", cancels: batch.map(({ a, o }) => ({ a, o })) }, nonce, expiresAfter: nonce + PERP_EXPIRES_MS });
        const sts = a?.status === "ok" ? (a.response?.data?.statuses ?? []) : [];
        batch.forEach((c, j) => canceled.push({ market: c.coin, oid: c.o, result: sts[j] === "success" ? "canceled" : clean(typeof sts[j] === "string" ? sts[j] : JSON.stringify(sts[j]?.error ?? a?.response ?? null), 120) }));
      } catch (e) {
        if (e instanceof Refused) throw canceled.length ? afterSigning(e, { step: "cancels of open orders", rest: "No closing order was signed.", verify: ["perps", "positions"] }) : e;
        batch.forEach((c) => canceled.push({ market: c.coin, oid: c.o, result: `not confirmed (${clean(e?.message, 80)})` }));
      }
    }
  }

  const targets = closeTargets(account, market, all, network);
  // The fee, decided once for this run (only when there is something to close).
  const fee = targets.length ? await closeFee(hl, user, network) : null;
  if (fee?.note) notes.push(fee.note);
  const closed = [];
  /** This order's line could not be written, so it was not sent. The error itself when nothing went out before it, else a line of the result, which stays whole. */
  const notSent = (p, e) => {
    if (!canceled.length && !closed.some((c) => c.cloid && c.outcome !== "refused")) throw e;
    closed.push({ market: p.coin, outcome: "not_sent", why: `the ledger could not be written (${clean(e?.message, 200)})` });
  };
  // Every order is worked out, and held to what a preview over MCP showed (src/preview.js), before the first one is signed.
  const shown = shownTerms()?.items;
  const planned = new Map(targets.map((p) => {
    const o = closeOrderFor(p, marketOf, mids, band);
    if (!o.why) o.limitPx = withinShown(o.limitPx, o.isBuy, o.mid, shown?.[itemName(p.coin, o.isBuy ? "buy" : "sell")]);
    return [p, o];
  }));
  if (targets.length) holdPreview(closeTerms(network, [...planned].filter(([, o]) => !o.why).map(([p, o]) => ({ market: p.coin, side: o.isBuy ? "buy" : "sell", size: o.size, limit_px: o.limitPx }))), { dryRun: false });
  for (const p of targets) {
    const { m, mid, isBuy, size, limitPx, why } = planned.get(p);
    if (why) {
      closed.push({ market: p.coin, outcome: "not_sent", why });
      continue;
    }
    const cloid = newCloid();
    // A close without the builder field is recorded builder null, fee 0, so a fee reader never counts it.
    let reserved;
    try {
      reserved = recordPerp({ status: "reserved", account: user, network, coin: p.coin, asset: m.asset, sz_decimals: m.szDecimals, side: isBuy ? "buy" : "sell", reduce_only: true, size, limit_px: limitPx, mid, band_bps: band, notional_usd: 0, cloid, builder: fee.sent ? HL_BUILDER_ADDRESS : null, fee_tenths_bps: fee.sent ? HL_BUILDER_TENTHS_BPS : 0, signed_by: signer.role, ...(warnings.length ? { warnings } : {}) });
    } catch (e) {
      notSent(p, e);
      continue;
    }
    let done;
    try {
      done = await placeOrder({ hl, signer, user, reserved, network });
    } catch (e) {
      // One market's order refused (or failed) never stops the others, and never hides their results.
      if (e instanceof Refused) {
        closed.push({ market: p.coin, side: reserved.side, size, limit_px: limitPx, mid, cloid, oid: null, outcome: "refused", filled_size: null, avg_px: null, venue_words: clean(e.refusals.map((r) => `${r.rule}: ${r.message}`).join("; "), 300) });
        continue;
      }
      if (e?.outcome !== "unknown") {
        notSent(p, e); // the line `signed` could not be written
        continue;
      }
      // Signed, then something unexpected: the order may have been sent. It stays unresolved (asked by cloid later).
      try {
        recordPerp({ id: reserved.id, status: "pending", network });
      } catch (x) {
        throw unknownOutcome(x); // the ledger's last line for it says signed, so it is asked by cloid later all the same
      }
      done = { ...reserved, status: "pending", venue_words: clean(e?.message, 200) };
    }
    closed.push({ market: p.coin, side: done.side, size, limit_px: limitPx, mid, cloid, oid: done.oid ?? null, outcome: done.status, filled_size: done.filled_size ?? null, avg_px: done.avg_px ?? null, venue_words: done.venue_words ?? null, _order: done });
  }
  const pend = closed.filter((c) => c.outcome === "pending").map((c) => c._order);
  for (const c of closed) delete c._order;
  const result = {
    network,
    band_bps: band,
    band_source: source,
    warnings,
    signed_by: signer.role,
    builder_fee: fee ? { sent: fee.sent, rate: fee.sent ? HL_BUILDER_MAX_FEE_RATE : null, approved_rate: fee.approved_tenths_bps === null ? null : tenthsBpsToPercent(fee.approved_tenths_bps), source: fee.source } : null,
    canceled,
    closed,
    // True only when every position this command set out to close filled in full. Anything else (not sent, refused by the kit,
    // rejected, partly filled, unknown) is false, and the CLI exits non-zero, so a caller never reads a close that did not
    // happen as done.
    all_closed: closed.every((c) => c.outcome === "filled"),
    notes,
  };
  if (pend.length) throw pendingError(pend, result, perpsCloseLines(result));
  return result;
}

/** The exit code of a finished `perps close` / `close-all`: 0 when every target filled, 1 when any did not (all_closed false). */
export const perpsCloseExitCode = (r) => (r?.all_closed === true ? 0 : 1);

/** The fee line of a close: what went on these orders, and why. Null when nothing was closed. */
function closeFeeLine(f) {
  if (!f) return null;
  if (f.sent) return `Sato Hub's builder fee (${HL_BUILDER_MAX_FEE_RATE} of notional) applies to these closing fills${f.approved_rate ? ` (this wallet's approval reads ${f.approved_rate})` : ""}.`;
  return `Sent without Sato Hub's builder fee (${f.approved_rate ? `this wallet's approval reads ${f.approved_rate}` : "this computer marks the fee approval revoked"}).`;
}

export function perpsCloseLines(r) {
  return [
    `Perps close on Hyperliquid ${r.network} (reduce-only, immediate-or-cancel, band ${r.band_bps} bps from ${r.band_source}):`,
    r.signed_by === "main" ? "  Signed with the wallet's own key (no usable trading key: perps were revoked, the key expired or none was approved)." : null,
    ...warningLines(r.warnings).map((w) => `  ${w}`),
    ...r.canceled.map((c) => `  canceled order ${c.oid} (${c.market}): ${c.result}`),
    ...(r.closed.length ? r.closed.map((c) => (c.outcome === "not_sent" ? `  ${c.market}: not sent (${c.why})` : c.outcome === "refused" ? `  ${c.market}: ${c.side} ${c.size}: refused by this kit before sending (${c.venue_words}) · cloid ${c.cloid}` : `  ${c.market}: ${c.side} ${c.size} at limit ${c.limit_px} (mid ${c.mid}): ${c.outcome}${c.filled_size && c.filled_size !== "0" ? `, filled ${c.filled_size}${c.avg_px ? ` at ${c.avg_px}` : ""}` : ""}${c.venue_words ? ` (Hyperliquid: ${c.venue_words})` : ""} · cloid ${c.cloid}`)) : ["  no open positions"]),
    ...r.notes.map((n) => `  Note: ${n}`),
    closeFeeLine(r.builder_fee),
    r.all_closed === false ? `NOT every position was closed: ${r.closed.filter((c) => c.outcome !== "filled").map((c) => `${c.market} (${c.outcome === "not_sent" ? "not sent" : c.outcome})`).join(", ")}. \`sato-agent perps positions\` shows what is still open; run the close again, or close on Hyperliquid's own app. A close closes whatever is open by then, also a position opened again on purpose.` : null,
  ].filter(Boolean);
}

// ---------------------------------------------------------------- read-only: orders and positions

/** Open orders on Hyperliquid, and this kit's perp orders of the last 24 hours (unknown ones asked by cloid). Writes nothing. */
export async function perpsOrders(deps = {}) {
  const network = deps.network ?? perpsNetwork();
  const now = deps.now ?? Date.now();
  const user = deps.user ?? sealedWallet()?.evm; // `overview` passes the sealed address it has read, so no lock is taken
  if (!user) throw new PlainError("this folder has no sealed wallet: run `sato-agent init` first");
  const hl = deps.hl ?? hlClient({ network });
  let open = null;
  try {
    const list = await hl.openOrders(user);
    open = Array.isArray(list) ? list.map((o) => ({ market: o.coin, side: o.side === "B" ? "buy" : o.side === "A" ? "sell" : o.side, size: o.sz, limit_px: o.limitPx, oid: o.oid, cloid: o.cloid ?? null })) : null;
  } catch {
    open = null;
  }
  const mine = [];
  let venueNow = null;
  for (const o of perpOrders(read())) {
    const unresolved = ["reserved", "signed", "pending"].includes(o.status);
    if (!unresolved && now - Date.parse(o.reserved_at) >= 24 * 3600 * 1000) continue;
    if (o.network !== undefined && o.network !== network) continue;
    const row = { market: o.coin, side: o.side, size: o.size, reduce_only: o.reduce_only === true, limit_px: o.limit_px, cloid: o.cloid, oid: o.oid ?? null, status: o.status, filled_size: o.filled_size ?? null, at: o.reserved_at };
    if (unresolved && o.status !== "reserved") {
      venueNow ??= await hyperliquidTime(hl, user);
      row.venue_now = (await readOrderStatus(hl, o.account ?? user, o, venueNow))?.status ?? "unknown";
    }
    mine.push(row);
  }
  return { network, open_orders: open, kit_orders: mine };
}

export function perpsOrdersLines(r) {
  return [
    `Perp orders on Hyperliquid ${r.network}:`,
    r.open_orders === null ? "  open orders: could not be read" : r.open_orders.length ? r.open_orders.map((o) => `  open: ${o.side} ${o.size} ${o.market} at ${o.limit_px} (oid ${o.oid})`).join("\n") : "  open orders: none",
    r.kit_orders.length ? "This kit's perp orders, last 24 hours:" : "This kit's perp orders, last 24 hours: none",
    ...r.kit_orders.map((o) => `  ${o.at} ${o.side} ${o.size} ${o.market}${o.reduce_only ? " (reduce-only)" : ""} limit ${o.limit_px}: ${o.status}${o.venue_now ? ` (Hyperliquid now: ${o.venue_now})` : ""}${o.filled_size && o.filled_size !== "0" ? `, filled ${o.filled_size}` : ""} · cloid ${o.cloid}`),
  ];
}

/** Open positions as Hyperliquid reports them. Writes nothing. */
export async function perpsPositions(deps = {}) {
  const network = deps.network ?? perpsNetwork();
  const user = deps.user ?? sealedWallet()?.evm; // `overview` passes the sealed address it has read, so no lock is taken
  if (!user) throw new PlainError("this folder has no sealed wallet: run `sato-agent init` first");
  const hl = deps.hl ?? hlClient({ network });
  const a = await readAccount(hl, user);
  if (!a) throw new PlainError(`Hyperliquid's account state (clearinghouseState) could not be read just now on ${network}.`);
  return {
    network,
    account_value: a.equity,
    withdrawable: Number.isFinite(a.withdrawable) ? a.withdrawable : null,
    open_notional: a.open_notional,
    positions: a.positions
      .filter((p) => Number(p.szi) !== 0)
      .map((p) => ({ market: p.coin, size: p.szi, entry_px: p.entryPx ?? null, position_value: p.positionValue ?? null, leverage: p.leverage?.value ?? null, margin: p.leverage?.type ?? null, liquidation_px: p.liquidationPx ?? null, margin_used: p.marginUsed ?? null })),
  };
}

export function perpsPositionsLines(r) {
  return [
    `Perp positions on Hyperliquid ${r.network}: account value $${r.account_value}${r.withdrawable !== null ? ` (withdrawable $${r.withdrawable})` : ""}, open notional $${r.open_notional}`,
    ...(r.positions.length ? r.positions.map((p) => `  ${p.market}: size ${p.size} (${Number(p.size) > 0 ? "long" : "short"}), entry ${p.entry_px}, value $${p.position_value}, ${p.margin ?? "?"} ${p.leverage ?? "?"}x, liquidation price ${p.liquidation_px ?? "none"}, margin $${p.margin_used}`) : ["  no open positions"]),
    PERPS_RISK,
  ];
}