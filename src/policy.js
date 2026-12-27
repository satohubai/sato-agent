// The owner's choices: spending limits, which chain(s) this agent works on,
// whether a Sato Hub check can stop a spend, and whether the agent asks first.
// There are NO defaults for limits or chains: how much the agent may spend, and
// where, is the owner's call. Until they are set, every spend is refused with
// the command that sets them.
//
// A limit of `null` means "no limit", chosen explicitly.
//
// What these choices are, honestly: they are enforced by this program, on the
// same computer that holds the key. They stop mistakes, loops, bad quotes and an
// agent that follows its rules. Since v0.6.0 a change that lets the agent do MORE
// (a raise) waits RAISE_DELAY_MS before it takes effect, is shown as pending in
// `status` and can be cancelled (`policy cancel`); a change that tightens takes
// effect at once. The files are sealed (src/integrity.js), so a hand edit freezes
// spending instead of slipping past the raise log. None of this stops a program
// that takes full control of this computer: it can read the key and sign without
// the kit. The hard bound is what the owner funds the wallet with.

import { isAddress as isEvmAddress } from "viem";
import { isAddress as isSolanaAddress } from "@solana/kit";
import { randomUUID } from "node:crypto";
import { isPractice, paths, readJson } from "./store.js";
import { DEFAULT_EVM_CHAIN, chainKeys, chainsWith, evmChainKeys, hasFeature, isEvm, labelList, labelOf, orList, pipeList } from "./chains.js";
import { PlainError, Refused } from "./errors.js";
import { capabilityOfFeature, reasonFor } from "./coverage/chains.js";
import { RAISE_DELAY_MS } from "./facts.js";
import { KIT_MODULES, modulesOf, parseModules, speaksOfModules, validModules } from "./modules.js";
import { PAUSE_ENDED, appendRow, commitPolicy, folderHasHistory, lastLedgerRepair, lastRecordedPolicy, pauseRefusal, policyFileText, sealedWallet, sha256, snapshot, withLedgerLock } from "./integrity.js";

export { Refused } from "./errors.js";

/**
 * How long a raise waits before it takes effect: 24 hours. It matches the rolling 24-hour limit, so a raise asked for by
 * anyone but the owner cannot take effect before the owner's next daily look at the chat or `status`, and before it does,
 * the agent can spend at most one more day under the limits the owner set. Shorter would land while the owner sleeps;
 * longer makes a real raise slow without adding a check. There is no way to skip it from this computer: anything the owner
 * could type to skip it, the agent could type too. (`unpause` ends a 24-hour integrity pause, never this wait: it only brings
 * forward the limits the upgrade itself queued from the owner's older policy; see unpausePlan.)
 */
export { RAISE_DELAY_MS };

export const POLICY_SCHEMA = "sato-agent.policy/v2";
// The chains an owner can choose: every chain in the registry (src/chains.js).
export const CHAINS = chainKeys();
/** How `--chains` is written in a message: one chain of the registry, or a comma-separated list ("base|bnb|...|base,bnb,..."). */
export const CHAINS_USAGE = `${pipeList(CHAINS)}|${CHAINS.join(",")}`;
// What a v0.1 policy (no `chains` field) meant: both chains that existed then. Pinned, so a chain added to the registry later
// never becomes allowed by a policy that never chose it.
const LEGACY_CHAINS = Object.freeze(["base", "solana"]);
// How strictly a Sato Hub check gates a spend (owner's choice; unset = it only informs).
export const CHECK_GATES = ["off", "no", "caution"]; // "no": refuse on a `no` verdict; "caution": refuse on `caution` or `no`
export const APPROVAL_MODES = ["auto", "ask"]; // "ask": every spend needs the owner's approval of that exact intent
export const UNAVAILABLE_MODES = ["allow", "refuse"]; // when the check cannot be run
// Purchases (gift cards, Amazon orders, checkouts): "ask" (the default, also when unset) shows the price and waits for the
// owner's yes; "auto" buys within the limits. x402 `pay` and `send` keep following `approval`.
export const PURCHASE_MODES = ["ask", "auto"];

/**
 * True unless BOTH choices are "auto": the stricter of `approval` and `purchase_approval` wins. An unset purchase choice
 * asks, and an owner who chose "ask before every payment" is asked before every purchase too.
 */
export const purchasesAsk = (p) => p?.purchase_approval !== "auto" || p?.approval === "ask";

/** Parse a limit: a plain positive decimal number of USD, or "none". */
export function parseLimit(raw, flag) {
  if (raw === undefined) throw new Error(`${flag} is required: a USD amount, or "none" for no limit`);
  if (typeof raw !== "string") throw new Error(`${flag} needs a value: a USD amount, or "none"`);
  if (raw.toLowerCase() === "none") return null;
  // At most 6 decimals (USDC's precision), the same rule as amounts: a limit is never rounded.
  if (!/^\d+(\.\d{1,6})?$/.test(raw) || !(Number(raw) > 0)) throw new Error(`${flag} must be a positive USD amount like 25 or 0.5 (at most 6 decimals), or "none" (got "${raw}")`);
  return Number(raw);
}

function parseChoice(raw, allowed, flag) {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !allowed.includes(raw.toLowerCase())) throw new Error(`${flag} must be one of: ${allowed.join(", ")}`);
  return raw.toLowerCase();
}

export function parseChains(raw) {
  if (raw === undefined) return undefined;
  const list = [...new Set(String(raw).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean))];
  if (!list.length || list.some((c) => !CHAINS.includes(c))) throw new Error(`--chains must be one or more of: ${CHAINS.join(", ")} (comma-separated)`);
  return list.sort();
}

/** Validate an allowlist: every entry must be a Base (0x…) or Solana address. */
export function parseAllowlist(list) {
  if (list === undefined || list === null) return list;
  for (const a of list) {
    // strict:false accepts any well-formed 0x address, whatever its letter case (comparison is case-insensitive anyway).
    if (!(isEvmAddress(a, { strict: false }) || isSolanaAddress(a))) throw new Error(`--allow: "${a}" is not a Base or Solana address`);
  }
  return [...new Set(list)];
}

/**
 * The policy in force now: policy.json with every queued raise whose time has come applied. Raises still waiting stay in
 * `pending` ({ part: { values, requested_at, effective_at } }), for `status` to show.
 */
export function loadPolicy({ now = Date.now(), unverified = false } = {}) {
  // For display only (status, policy show, address): the file as it is, even when it no longer matches its seal.
  if (unverified) return fold(readJson(paths.policy()), now);
  // Everything that decides a spend reads policy.json once, under the ledger lock, and only if it matches its seal: a file
  // swapped in for a moment (approval: auto, the gate off) is refused, never acted on.
  const s = snapshot();
  const bad = s.problems.filter((p) => p.rule === "policy_tampered");
  if (bad.length) throw new Refused(bad);
  return s.policyText === null ? null : fold(parsePolicyText(s.policyText), now);
}

function parsePolicyText(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Refused([{ rule: "policy_unreadable", limit: null, observed: null, message: "the limits file (policy.json) cannot be read; nothing is spent until the owner looks" }]);
  }
}

/**
 * What a folder with no limits but a history starts from: nothing allowed. The first `policy set` there (after a repair that
 * removed the limits, a restore, or the upgrade that sealed the folder) is compared with it, so every part of it waits 24 hours
 * like any raise, instead of taking effect at once as in a brand-new folder.
 */
/** The first line of `raises` on a policy set in a folder with a history and no limits. */
export const FROM_NOTHING_RAISE = "no limits were in force; this folder has a history (a repair, a restore or the upgrade), so they wait like a raise";

const NOTHING_ALLOWED = Object.freeze({
  max_usd_per_tx: 0,
  max_usd_per_day: 0,
  allow_recipients: [],
  chains: [],
  check_gate: "caution",
  on_check_unavailable: "refuse",
  approval: "ask",
  purchase_approval: "ask",
  swaps_off: true,
  bridges_off: true,
  max_slippage_bps: 1,
  max_trades_per_day: 0,
  // Perps (Hyperliquid): off, no market, and every cap at 0, a value no owner can type (each counts as "not set").
  perps_off: true,
  perp_markets: Object.freeze([]),
  max_perp_notional_per_order: 0,
  max_perp_notional_per_day: 0,
  max_perp_leverage: 0,
  max_perp_orders_per_day: 0,
  // Action tools on `sato-agent mcp`: off.
  mcp_actions: false,
});

/** Apply the queued raises that are due at `now`. An entry whose time cannot be read never takes effect. */
export function fold(p, now = Date.now()) {
  if (!p || !p.pending || typeof p.pending !== "object") return p;
  const out = { ...p };
  const left = {};
  for (const [key, e] of Object.entries(p.pending)) {
    const part = PARTS.find((x) => x.key === key);
    if (part && e && e.values && typeof e.values === "object" && Date.parse(e.effective_at) <= now) {
      for (const f of part.fields) if (Object.hasOwn(e.values, f)) out[f] = e.values[f];
    } else left[key] = e;
  }
  if (Object.keys(left).length) out.pending = left;
  else delete out.pending;
  return out;
}

const norm = (a) => (a.startsWith("0x") ? a.toLowerCase() : a);
const higher = (next, prev) => (prev === null ? false : next === null ? true : next > prev);
const looser = (order, next, prev) => order.indexOf(next ?? order[0]) < order.indexOf(prev ?? order[0]);

const isLimit = (v) => v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0);
const isCount = (v) => v === undefined || v === null || (Number.isInteger(v) && v >= 0);
const oneOf = (v, allowed) => v === undefined || v === null || allowed.includes(v);
const stringList = (v) => Array.isArray(v) && v.every((x) => typeof x === "string");

// A standing unit cap: how much of one token the agent may send where the kit has no price for it, in the token's smallest units.
// The spending authority reads it (SATO_AGENT_AUTHORITY=on); it is nothing to today's USD limits.
const UNITS = /^[1-9][0-9]{0,76}$/;
const validUnitCap = (c) => Boolean(c) && typeof c.chain === "string" && typeof c.asset === "string" && UNITS.test(c.per_24h_units ?? "") && (c.per_tx_units === null || UNITS.test(c.per_tx_units ?? ""));
const sameToken = (a, b) => a.chain === b.chain && String(a.asset).toLowerCase() === String(b.asset).toLowerCase() && (!String(a.asset).startsWith("0x") ? a.asset === b.asset : true);
const atMost = (a, b) => b === null || (a !== null && BigInt(a) <= BigInt(b));
const withinCap = (cap, caps) => (caps ?? []).some((p) => sameToken(cap, p) && atMost(cap.per_24h_units, p.per_24h_units) && atMost(cap.per_tx_units, p.per_tx_units));
const smaller = (a, b) => (a === null ? b : b === null ? a : BigInt(a) <= BigInt(b) ? a : b);

/** `--unit-cap chain:asset:per_tx_units:per_24h_units` (repeatable; "none" for no per-send part, or alone to remove every cap). */
export function parseUnitCaps(list) {
  if (list === undefined) return undefined;
  if (list.length === 1 && list[0] === "none") return [];
  const caps = list.map((raw) => {
    const [chain, asset, perTx, perDay, extra] = String(raw).split(":");
    const address = chain && isEvm(chain) ? isEvmAddress(asset ?? "", { strict: false }) : chain === "solana" && isSolanaAddress(asset ?? "");
    const cap = { chain, asset, per_tx_units: perTx === "none" ? null : perTx, per_24h_units: perDay };
    if (extra !== undefined || !chainKeys().includes(chain) || !address || !validUnitCap(cap)) throw new Error("--unit-cap is <chain>:<token address>:<per send, smallest units|none>:<per 24 hours, smallest units>, or `none` to remove every cap");
    return cap;
  });
  if (caps.some((c, i) => caps.findIndex((d) => sameToken(c, d)) !== i)) throw new Error("--unit-cap names one token twice");
  return caps;
}

/**
 * A policy with a missing limit or allowlist reads it as `null` ("no limit", "any recipient"), the way evaluate() acts on it, so a
 * missing key is seen as the raise it is, never as "unchanged".
 */
export function normalizePolicy(p) {
  if (!p || typeof p !== "object") return p;
  return { ...p, max_usd_per_tx: p.max_usd_per_tx ?? null, max_usd_per_day: p.max_usd_per_day ?? null, allow_recipients: p.allow_recipients ?? null };
}

/** The fields of a policy that are not of a shape the kit writes (a string for a limit, a list that is not a list...). Empty = fine. */
export function policyShapeProblems(p) {
  if (!p || typeof p !== "object" || Array.isArray(p)) return ["policy"];
  const n = normalizePolicy(p);
  const bad = [];
  if (!isLimit(n.max_usd_per_tx)) bad.push("max_usd_per_tx");
  if (!isLimit(n.max_usd_per_day)) bad.push("max_usd_per_day");
  if (!(n.allow_recipients === null || stringList(n.allow_recipients))) bad.push("allow_recipients");
  if (!(n.chains === undefined || n.chains === null || stringList(n.chains))) bad.push("chains");
  if (!(n.modules === undefined || validModules(n.modules))) bad.push("modules");
  if (!(n.unit_caps === undefined || (Array.isArray(n.unit_caps) && n.unit_caps.every(validUnitCap)))) bad.push("unit_caps");
  if (!isCount(n.max_slippage_bps)) bad.push("max_slippage_bps");
  if (!isCount(n.max_trades_per_day)) bad.push("max_trades_per_day");
  if (n.max_gas_usd_per_tx !== undefined && !isLimit(n.max_gas_usd_per_tx)) bad.push("max_gas_usd_per_tx");
  if (!oneOf(n.check_gate, CHECK_GATES)) bad.push("check_gate");
  if (!oneOf(n.approval, APPROVAL_MODES)) bad.push("approval");
  if (!oneOf(n.on_check_unavailable, UNAVAILABLE_MODES)) bad.push("on_check_unavailable");
  if (!oneOf(n.purchase_approval, PURCHASE_MODES)) bad.push("purchase_approval");
  for (const k of ["swaps_off", "bridges_off", "perps_off"]) if (!(n[k] === undefined || typeof n[k] === "boolean")) bad.push(k);
  // Perps: a missing part is "not set" (never "no limit"); null ("none") is allowed for the USD caps and the order count only.
  if (!(n.perp_markets === undefined || (stringList(n.perp_markets) && n.perp_markets.every((m) => PERP_MARKET.test(m))))) bad.push("perp_markets");
  for (const k of ["max_perp_notional_per_order", "max_perp_notional_per_day"]) if (!(n[k] === undefined || isLimit(n[k]))) bad.push(k);
  if (!(n.max_perp_leverage === undefined || (Number.isInteger(n.max_perp_leverage) && n.max_perp_leverage >= 0 && n.max_perp_leverage <= PERP_MAX_LEVERAGE_INPUT))) bad.push("max_perp_leverage");
  if (!isCount(n.max_perp_orders_per_day)) bad.push("max_perp_orders_per_day");
  if (!(n.mcp_actions === undefined || typeof n.mcp_actions === "boolean")) bad.push("mcp_actions");
  if (!(n.pending === undefined || (n.pending && typeof n.pending === "object" && !Array.isArray(n.pending)))) bad.push("pending");
  return bad;
}

/** Every way a change can let the agent do MORE than before. Empty = not a raise. */
export function raisesBetween(prev, next) {
  if (!prev) return [];
  prev = normalizePolicy(prev);
  next = normalizePolicy(next);
  const r = [];
  if (higher(next.max_usd_per_tx, prev.max_usd_per_tx)) r.push("max_usd_per_tx");
  if (higher(next.max_usd_per_day, prev.max_usd_per_day)) r.push("max_usd_per_day");
  if (Array.isArray(prev.allow_recipients)) {
    if (next.allow_recipients === null) r.push("allow_recipients removed");
    else if (next.allow_recipients.some((a) => !prev.allow_recipients.map(norm).includes(norm(a)))) r.push("allow_recipients widened");
  }
  if ((next.unit_caps ?? []).some((c) => !withinCap(c, prev.unit_caps))) r.push("unit_caps widened");
  if (Array.isArray(prev.chains) && (next.chains ?? LEGACY_CHAINS).some((c) => !prev.chains.includes(c))) r.push("chains widened");
  // Modules (src/modules.js): never chosen means all of them, so a first choice is a tightening and another module after it is a raise.
  if (modulesOf(next).some((m) => !modulesOf(prev).includes(m))) r.push("modules widened");
  // Gates order strictest-last; a move toward "off" (or unset) loosens.
  if (looser(["off", "no", "caution"], next.check_gate, prev.check_gate)) r.push("check_gate loosened");
  if (prev.approval === "ask" && next.approval !== "ask") r.push("approval: ask -> auto");
  // Unset means "ask", so unset -> auto is a raise too.
  if (purchasesAsk(prev) && !purchasesAsk(next)) r.push("purchases: ask -> auto");
  // Unset counts as "refuse" (gateRefusals fails closed), so unset -> allow is a raise too. It only means something while a
  // gate is on before and after: turning a gate on from "off" never lets the agent do more, whatever it does when a check can't run.
  const gateOn = (p) => p.check_gate === "no" || p.check_gate === "caution";
  if (gateOn(prev) && gateOn(next) && (prev.on_check_unavailable ?? "refuse") === "refuse" && next.on_check_unavailable === "allow") r.push("on_check_unavailable: refuse -> allow");
  // Swaps: turning them on, removing or raising a cap all let the agent do more.
  if (swapsEnabled(next) && !swapsEnabled(prev)) r.push("swaps turned on");
  // Bridges (v0.5): turning them on lets the agent do more.
  if (bridgesEnabled(next) && !bridgesEnabled(prev)) r.push("bridges turned on");
  // The optional cap on one transaction's network fee: setting or lowering it applies at once; raising or removing it waits.
  if (typeof prev.max_gas_usd_per_tx === "number" && !(typeof next.max_gas_usd_per_tx === "number" && next.max_gas_usd_per_tx <= prev.max_gas_usd_per_tx)) r.push("max_gas_usd_per_tx");
  // Action tools on `sato-agent mcp`: an MCP host can then ask for spends, inside every other limit.
  if (next.mcp_actions === true && prev.mcp_actions !== true) r.push("mcp actions turned on");
  if (swapsEnabled(prev) && swapsEnabled(next)) {
    if (Number.isInteger(prev.max_slippage_bps) && !(Number.isInteger(next.max_slippage_bps) && next.max_slippage_bps <= prev.max_slippage_bps)) r.push("max_slippage_bps");
    if (Number.isInteger(prev.max_trades_per_day) && !(Number.isInteger(next.max_trades_per_day) && next.max_trades_per_day <= prev.max_trades_per_day)) r.push("max_trades_per_day");
  }
  // Perps (Hyperliquid): turning them on, a new market, and any higher cap let the agent do more, whether perps are on yet or not
  // (limits chosen while perps are off still wait, so the owner meets every one of them as pending). A part never set reads as
  // "nothing allowed", so setting it the first time is a raise too.
  if (perpsOn(next) && !perpsOn(prev)) r.push("perps turned on");
  const prevMarkets = Array.isArray(prev.perp_markets) ? prev.perp_markets : [];
  if (Array.isArray(next.perp_markets) && next.perp_markets.some((m) => !prevMarkets.includes(m))) r.push("perp_markets widened");
  for (const k of ["max_perp_notional_per_order", "max_perp_notional_per_day", "max_perp_leverage", "max_perp_orders_per_day"]) if (perpRank(next[k]) > perpRank(prev[k])) r.push(k);
  return r;
}

/** A perps cap as "how much it allows": never set (or 0) allows nothing, null ("none") allows anything. */
const perpRank = (v) => (v === null ? Infinity : typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

// ---------- perps (Hyperliquid) ----------
/** A Hyperliquid perp market name on the main perp DEX, as Hyperliquid writes it (BTC, ETH, kPEPE): letters and digits only. */
export const PERP_MARKET = /^[A-Za-z0-9]{1,20}$/;
/** The highest leverage `--perp-max-leverage` takes: the signer's own bound (src/perps/signer.js updateLeverage). Not a kit ceiling. */
export const PERP_MAX_LEVERAGE_INPUT = 100;
/** Each perps part, its policy field and the flag that sets it. All are required before perps can be turned on. */
export const PERP_PARTS = Object.freeze([
  { field: "perp_markets", flag: "--perp-markets" },
  { field: "max_perp_notional_per_order", flag: "--perp-max-order" },
  { field: "max_perp_notional_per_day", flag: "--perp-max-day" },
  { field: "max_perp_leverage", flag: "--perp-max-leverage" },
  { field: "max_perp_orders_per_day", flag: "--perp-max-orders-per-day" },
]);

/** Perps are switched on in this policy (`perps_off: false`). Absent, or anything else, is off: perps are off unless set. */
export const perpsOn = (p) => Boolean(p) && p.perps_off === false;

/** The flags of the perps parts this policy has not set. A cap of 0 (the "nothing allowed" value) counts as not set. */
export function perpPartsMissing(p) {
  const set = {
    perp_markets: (v) => Array.isArray(v),
    max_perp_notional_per_order: (v) => v === null || (typeof v === "number" && Number.isFinite(v) && v > 0),
    max_perp_notional_per_day: (v) => v === null || (typeof v === "number" && Number.isFinite(v) && v > 0),
    max_perp_leverage: (v) => Number.isInteger(v) && v >= 1,
    max_perp_orders_per_day: (v) => v === null || (Number.isInteger(v) && v >= 1),
  };
  return PERP_PARTS.filter(({ field }) => !set[field](p?.[field])).map(({ flag }) => flag);
}

/** Perps are on AND every perps part is set, in this policy (pass the policy in force for "now"). */
export const perpsEnabled = (p) => perpsOn(p) && perpPartsMissing(p).length === 0;

/** The owner's perps limits command, with placeholders only (BTC and ETH are examples of the form): the kit never picks a market or a limit. */
export const PERPS_SET_COMMAND = "sato-agent policy set --perps on --perp-markets <BTC,ETH,...> --perp-max-order <usd|none> --perp-max-day <usd|none> --perp-max-leverage <n> --perp-max-orders-per-day <n|none>";
const PERPS_SET_LINE = `\`${PERPS_SET_COMMAND}\``;
/** How a refusal says to set perps up: the one command first, the two steps as the other way. */
const PERPS_HOW = `The owner runs \`sato-agent perps setup …\` once (\`sato-agent help\` lists its values), or sets the limits with ${PERPS_SET_LINE} and then runs \`sato-agent perps enable\`. Turning perps on takes effect 24 hours later.`;

/**
 * Why perps cannot be used under this policy, as refusals (empty = they can): `perps_not_enabled` (off, or still waiting) and
 * `perp_limits_not_set` (a part missing). `requested: true` reads every queued raise as if it were in force: what the owner has ASKED
 * for, used by `perps enable` (setup may run while the 24-hour wait runs; opening a position never does).
 */
export function perpsRefusals(p, { now = Date.now(), requested = false } = {}) {
  const pol = p ? fold(p, requested ? Infinity : now) : p;
  const out = [];
  if (!perpsOn(pol)) {
    const waiting = !requested && p?.pending?.perps ? ` Turning them on was asked for and takes effect at ${p.pending.perps.effective_at}.` : "";
    out.push({ rule: "perps_not_enabled", limit: null, observed: null, message: `perps are off for this agent.${waiting || ` ${PERPS_HOW}`}` });
  }
  const missing = perpPartsMissing(pol);
  if (missing.length) out.push({ rule: "perp_limits_not_set", limit: PERP_PARTS.map((x) => x.flag), observed: missing, message: `every perps limit must be set by the owner first (no defaults); missing: ${missing.join(", ")}. ${PERPS_HOW}` });
  return out;
}

/**
 * For `perps setup`, which hands the owner's perps values to setPolicy: what of them the policy does not already have, read with the
 * same parsers and against what the owner has ASKED for (in force, or waiting its 24 hours). `changed`: there is something to write.
 * `missing`: the flags of the values neither typed now nor set before (perps need the price band too, or nothing can be opened).
 */
export function perpsChoices({ perpMarkets, perpMaxOrder, perpMaxDay, perpMaxLeverage, perpMaxOrdersPerDay, swapSlippageBps }, p) {
  const asked = fold(p ?? {}, Infinity);
  const given = {
    perp_markets: parsePerpsMarkets(perpMarkets),
    max_perp_notional_per_order: perpMaxOrder === undefined ? undefined : parseLimit(perpMaxOrder, "--perp-max-order"),
    max_perp_notional_per_day: perpMaxDay === undefined ? undefined : parseLimit(perpMaxDay, "--perp-max-day"),
    max_perp_leverage: parsePerpLeverage(perpMaxLeverage),
    max_perp_orders_per_day: parsePerpOrders(perpMaxOrdersPerDay),
  };
  const band = parseBps(swapSlippageBps);
  if (band !== undefined && typeof band !== "number") throw new Error("perps setup takes --swap-slippage-bps as a number from 1 to 500: it is the price band of every perp order");
  if (band !== undefined) given.max_slippage_bps = band;
  const merged = { ...asked };
  for (const [k, v] of Object.entries(given)) if (v !== undefined) merged[k] = v;
  const missing = perpPartsMissing(merged);
  if (!Number.isInteger(merged.max_slippage_bps)) missing.push("--swap-slippage-bps");
  const changed = !perpsOn(asked) || Object.entries(given).some(([k, v]) => v !== undefined && canon(v) !== canon(asked[k]));
  return { changed, missing };
}

function parsePerpsMarkets(raw) {
  if (raw === undefined) return undefined;
  const list = [...new Set(String(raw).split(",").map((s) => s.trim()).filter(Boolean))];
  if (!list.length || list.some((m) => !PERP_MARKET.test(m))) throw new Error("--perp-markets must be one or more Hyperliquid perp market names as Hyperliquid writes them, comma-separated (like BTC,ETH)");
  return list.sort();
}

function parsePerpLeverage(raw) {
  if (raw === undefined) return undefined;
  if (typeof raw === "string" && raw.toLowerCase() === "none") throw new Error("--perp-max-leverage can never be \"none\": choose a whole number (1 = no leverage)");
  if (typeof raw !== "string" || !/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > PERP_MAX_LEVERAGE_INPUT) throw new Error(`--perp-max-leverage must be a whole number from 1 to ${PERP_MAX_LEVERAGE_INPUT} (each market also has its own maximum)`);
  return Number(raw);
}

function parsePerpOrders(raw) {
  if (raw === undefined) return undefined;
  if (typeof raw === "string" && raw.toLowerCase() === "none") return null;
  if (typeof raw !== "string" || !/^\d+$/.test(raw) || Number(raw) < 1) throw new Error("--perp-max-orders-per-day must be a whole number of perp orders per 24 hours (1 or more), or \"none\"");
  return Number(raw);
}

/**
 * Swaps are on once the owner's spending limits exist (owner decision 2026-10-09: the
 * owner is told they can trade any token; slippage and price impact come up per trade,
 * not at setup). `--swaps off` turns them off. The slippage and trades-per-24h caps are
 * optional, and enforced when set.
 */
export const swapsEnabled = (p) => Boolean(p) && p.swaps_off !== true && !isLegacySwapsOff(p);

/**
 * A policy written before v0.3 that had swaps OFF. v0.2's "off" deleted the caps and left no marker, and v0.2 only
 * turned swaps on by setting a slippage cap, so a policy with neither a `swaps_off` key nor a slippage cap is one the
 * owner never turned swaps on for. It stays off until the owner runs `policy set --swaps on` (which is then a raise).
 * From v0.3 on, setPolicy always writes an explicit `swaps_off` boolean.
 */
export const isLegacySwapsOff = (p) => Boolean(p) && !Object.hasOwn(p, "swaps_off") && !Number.isInteger(p.max_slippage_bps);

/**
 * Bridges (a move of the agent's own funds from one of its chains to another, through deBridge) are on once the owner's policy says so:
 * a policy written by v0.5 or later always carries an explicit `bridges_off` (false for a new policy), and `policy set --bridges
 * off|on` changes it. A policy written BEFORE v0.5 has no such key and reads as OFF, like swaps for a pre-v0.3 policy: the owner has
 * never been told bridging exists, so it stays off until they say `policy set --bridges on` (which is then a raise). The same limits
 * (per transaction, per 24 hours) apply as for a swap.
 */
export const bridgesEnabled = (p) => Boolean(p) && p.bridges_off !== true && !isLegacyBridgesOff(p);

/** A policy written before v0.5: it has no `bridges_off` key, so bridging was never offered to its owner and stays off. */
export const isLegacyBridgesOff = (p) => Boolean(p) && !Object.hasOwn(p, "bridges_off");

function parseBps(raw) {
  if (raw === undefined) return undefined;
  if (raw === "off") return "off";
  if (raw === "none") return null;
  // 500 bps (5%) is the most either chain's swap path accepts.
  if (typeof raw !== "string" || !/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 500) throw new Error("--swap-slippage-bps must be a whole number from 1 to 500 (basis points; 50 = 0.5%), \"none\" for no cap, or \"off\" to turn swaps off");
  return Number(raw);
}

function parseTrades(raw) {
  if (raw === undefined) return undefined;
  if (typeof raw === "string" && raw.toLowerCase() === "none") return null;
  if (typeof raw !== "string" || !/^\d+$/.test(raw) || Number(raw) < 1) throw new Error("--max-trades-per-day must be a whole number of swaps per 24 hours (1 or more), or \"none\"");
  return Number(raw);
}

const limitText = (v) => (v === null || v === undefined ? "no limit" : `$${v}`);
const gateText = (p) => (p.check_gate === "no" || p.check_gate === "caution" ? `stop on "${p.check_gate === "caution" ? "caution or no" : "no"}"${p.on_check_unavailable ? ` (if a check can't run: ${p.on_check_unavailable})` : ""}` : "inform only");
const listText = (l) => (Array.isArray(l) ? (l.length ? l.join(", ") : "none") : "any");
export const unitCapsText = (l) => (l?.length ? l.map((c) => `${c.chain}:${c.asset}:${c.per_tx_units ?? "none"}:${c.per_24h_units}`).join(", ") : "none");
// Perps parts: an unset part is "not set", never "any" or "no limit".
const marketsText = (l) => (Array.isArray(l) ? (l.length ? l.join(", ") : "none") : "not set");
const perpUsdText = (v) => (v === undefined ? "not set" : v === null ? "no limit" : `$${v}`);
const leverageText = (v) => (Number.isInteger(v) && v >= 1 ? `${v}x` : "not set");
const countText = (v) => (v === undefined ? "not set" : v === null ? "no cap" : String(v));
/** While a raise of this field waits, the old value stays in force (a field never set stays unset: its key is dropped). */
const keepOld = (field) => (_n, c) => ({ [field]: c?.[field] });

/**
 * The parts of the policy a raise can loosen, with the fields each covers. A change that loosens a part is queued for
 * RAISE_DELAY_MS in `pending`; until then the part keeps its old value (for a list, only what stays on it: removing an address
 * or a chain is a tightening and applies at once). A change that tightens a part, or sets it again, applies at once and drops
 * anything queued for that part: the owner's latest word on it wins. `raise` names the raisesBetween() lines that belong to it.
 */
export const PARTS = [
  { key: "per_tx", fields: ["max_usd_per_tx"], opts: ["perTx"], raise: ["max_usd_per_tx"], text: (c, n) => `per transaction: ${limitText(c.max_usd_per_tx)} → ${limitText(n.max_usd_per_tx)}` },
  { key: "per_day", fields: ["max_usd_per_day"], opts: ["perDay"], raise: ["max_usd_per_day"], text: (c, n) => `per 24 hours: ${limitText(c.max_usd_per_day)} → ${limitText(n.max_usd_per_day)}` },
  {
    key: "recipients",
    fields: ["allow_recipients"],
    opts: ["allowRecipients"],
    raise: ["allow_recipients removed", "allow_recipients widened"],
    meet: (n, c) => ({ allow_recipients: n.allow_recipients === null ? c.allow_recipients : c.allow_recipients.filter((a) => n.allow_recipients.map(norm).includes(norm(a))) }),
    text: (c, n) => `recipients: ${listText(c.allow_recipients)} → ${listText(n.allow_recipients)}`,
  },
  {
    key: "unit_caps",
    fields: ["unit_caps"],
    opts: ["unitCaps"],
    raise: ["unit_caps widened"],
    // While a raise waits, a token keeps the smaller of the old cap and the new one, and a new token has none.
    meet: (n, c) => ({
      unit_caps: (c.unit_caps ?? []).flatMap((old) => {
        const now = (n.unit_caps ?? []).find((x) => sameToken(x, old));
        return now ? [{ ...old, per_tx_units: smaller(old.per_tx_units, now.per_tx_units), per_24h_units: smaller(old.per_24h_units, now.per_24h_units) }] : [];
      }),
    }),
    text: (c, n) => `unit caps: ${unitCapsText(c.unit_caps)} → ${unitCapsText(n.unit_caps)}`,
  },
  {
    key: "chains",
    fields: ["chains"],
    opts: ["chains"],
    raise: ["chains widened"],
    meet: (n, c) => ({ chains: c.chains.filter((x) => (n.chains ?? LEGACY_CHAINS).includes(x)) }),
    text: (c, n) => `chains: ${listText(c.chains)} → ${listText(n.chains)}`,
  },
  {
    key: "modules",
    fields: ["modules"],
    opts: ["modules"],
    raise: ["modules widened"],
    meet: (n, c) => ({ modules: modulesOf(c).filter((m) => modulesOf(n).includes(m)) }),
    text: (c, n) => `modules: ${listText(modulesOf(c))} → ${listText(modulesOf(n))}`,
  },
  { key: "check_gate", fields: ["check_gate", "on_check_unavailable"], opts: ["checkGate", "onCheckUnavailable"], raise: ["check_gate loosened", "on_check_unavailable: refuse -> allow"], text: (c, n) => `Sato Hub checks: ${gateText(c)} → ${gateText(n)}` },
  { key: "approval", fields: ["approval"], opts: ["approval"], raise: ["approval: ask -> auto"], text: (c, n) => `approval: ${c.approval ?? "auto"} → ${n.approval ?? "auto"}` },
  { key: "purchases", fields: ["purchase_approval"], opts: ["purchases"], raise: ["purchases: ask -> auto"], text: (c, n) => `purchases: ${c.purchase_approval ?? "ask"} → ${n.purchase_approval ?? "ask"}` },
  { key: "swaps", fields: ["swaps_off"], opts: ["swaps"], raise: ["swaps turned on"], meet: (_n, c) => ({ swaps_off: !swapsEnabled(c) }), text: () => "swaps: off → on" },
  { key: "slippage", fields: ["max_slippage_bps"], opts: ["swapSlippageBps"], raise: ["max_slippage_bps"], text: (c, n) => `swap slippage cap: ${c.max_slippage_bps ?? "none"} bps → ${Number.isInteger(n.max_slippage_bps) ? `${n.max_slippage_bps} bps` : "no cap"}` },
  { key: "trades", fields: ["max_trades_per_day"], opts: ["maxTradesPerDay"], raise: ["max_trades_per_day"], text: (c, n) => `swaps per 24 hours: ${c.max_trades_per_day ?? "no cap"} → ${Number.isInteger(n.max_trades_per_day) ? n.max_trades_per_day : "no cap"}` },
  { key: "gas", fields: ["max_gas_usd_per_tx"], opts: ["maxGasUsdPerTx"], raise: ["max_gas_usd_per_tx"], text: (c, n) => `network fee cap per transaction: ${typeof c.max_gas_usd_per_tx === "number" ? `$${c.max_gas_usd_per_tx}` : "no cap"} → ${typeof n.max_gas_usd_per_tx === "number" ? `$${n.max_gas_usd_per_tx}` : "no cap"}` },
  { key: "bridges", fields: ["bridges_off"], opts: ["bridges"], raise: ["bridges turned on"], meet: (_n, c) => ({ bridges_off: !bridgesEnabled(c) }), text: () => "bridges: off → on" },
  { key: "mcp_actions", fields: ["mcp_actions"], opts: ["mcpActions"], raise: ["mcp actions turned on"], meet: () => ({ mcp_actions: false }), text: () => "MCP action tools: off → on" },
  // Perps (Hyperliquid). While a raise waits, a part keeps its old value, and a part never set stays unset (never "no limit").
  { key: "perps", fields: ["perps_off"], opts: ["perps"], raise: ["perps turned on"], meet: (_n, c) => ({ perps_off: !perpsOn(c) }), text: () => "perps: off → on" },
  {
    key: "perp_markets",
    fields: ["perp_markets"],
    opts: ["perpMarkets"],
    raise: ["perp_markets widened"],
    meet: (n, c) => ({ perp_markets: Array.isArray(c.perp_markets) ? c.perp_markets.filter((m) => (n.perp_markets ?? []).includes(m)) : c.perp_markets }),
    text: (c, n) => `perp markets: ${marketsText(c.perp_markets)} → ${marketsText(n.perp_markets)}`,
  },
  { key: "perp_order", fields: ["max_perp_notional_per_order"], opts: ["perpMaxOrder"], raise: ["max_perp_notional_per_order"], meet: keepOld("max_perp_notional_per_order"), text: (c, n) => `perp notional per order: ${perpUsdText(c.max_perp_notional_per_order)} → ${perpUsdText(n.max_perp_notional_per_order)}` },
  { key: "perp_day", fields: ["max_perp_notional_per_day"], opts: ["perpMaxDay"], raise: ["max_perp_notional_per_day"], meet: keepOld("max_perp_notional_per_day"), text: (c, n) => `perp notional opened per 24 hours: ${perpUsdText(c.max_perp_notional_per_day)} → ${perpUsdText(n.max_perp_notional_per_day)}` },
  { key: "perp_leverage", fields: ["max_perp_leverage"], opts: ["perpMaxLeverage"], raise: ["max_perp_leverage"], meet: keepOld("max_perp_leverage"), text: (c, n) => `perp leverage: ${leverageText(c.max_perp_leverage)} → ${leverageText(n.max_perp_leverage)}` },
  { key: "perp_orders", fields: ["max_perp_orders_per_day"], opts: ["perpMaxOrdersPerDay"], raise: ["max_perp_orders_per_day"], meet: keepOld("max_perp_orders_per_day"), text: (c, n) => `perp orders per 24 hours: ${countText(c.max_perp_orders_per_day)} → ${countText(n.max_perp_orders_per_day)}` },
];

const pickFields = (p, fields) => Object.fromEntries(fields.map((f) => [f, p?.[f] ?? null]));
const canon = (v) => JSON.stringify(v, (_k, x) => (Array.isArray(x) ? [...x].map((a) => (typeof a === "string" ? norm(a) : a)).sort() : x));
const iso = (ms) => new Date(ms).toISOString();

/**
 * Each raise still waiting in `p.pending`, described against the policy in force now:
 * [{ part, change: "per 24 hours: $10 → $100", requested_at, effective_at }].
 */
export function pendingRaises(p) {
  if (!p?.pending) return [];
  return Object.entries(p.pending).map(([key, e]) => {
    const part = PARTS.find((x) => x.key === key);
    const change = part && e?.values ? part.text(p, { ...p, ...e.values }) : key;
    return { part: key, change, requested_at: e?.requested_at ?? null, effective_at: e?.effective_at ?? null };
  });
}

/** The policy file as verified, under the ledger lock: refused while anything is frozen (the owner repairs first). */
function verifiedStored() {
  const s = snapshot();
  if (s.problems.length) throw new Refused(s.problems);
  return { stored: s.policyText === null ? null : parsePolicyText(s.policyText), rows: s.rows, modulesChosen: Boolean(s.modules_chosen) };
}

/**
 * Set or change the owner's choices. The first time, both limits and the chains
 * are required (no defaults). Later calls may change any one. A change that lets
 * the agent do more (a raise) is queued for RAISE_DELAY_MS and returned in
 * `queued`, for the agent to tell the owner; the rest applies at once. Returns the
 * policy in force, what (if anything) the change loosened, and what was queued.
 */
export function setPolicy(opts, o = {}) {
  // One step under the ledger lock: the policy it starts from is the one it verified, and nothing changes underneath it.
  return withLedgerLock(() => setPolicyLocked(opts, o));
}

function setPolicyLocked(opts, { now = Date.now() } = {}) {
  const { perTx, perDay, allowRecipients, chains, checkGate, approval, onCheckUnavailable, swapSlippageBps, maxTradesPerDay, maxGasUsdPerTx, swaps, purchases, bridges, perps, perpMarkets, perpMaxOrder, perpMaxDay, perpMaxLeverage, perpMaxOrdersPerDay, modules, unitCaps, mcpActions } = opts;
  const { stored, rows, modulesChosen } = verifiedStored();
  // If policy.json is gone (removed by a repair, or never written after a crash) but the
  // ledger recorded one, compare against that: starting over must still show up as a raise,
  // and wait like one. With none recorded, a folder with a history starts from "nothing allowed".
  const recorded = stored ? null : lastRecordedPolicy(rows);
  const base = stored ?? recorded;
  const prev = base ? fold(base, now) : null;
  // What the change is measured against: the policy in force, or "nothing allowed" in a folder with no limits but a history.
  const fromNothing = !prev && folderHasHistory(rows);
  // A folder that lost its limits (a repair) also lost its choice of modules. If one was ever made here, or nothing can rule it out (the
  // seal says so, src/integrity.js), it starts again from "research" alone: every other module waits 24 hours too, and the owner says which.
  const choseBefore = !speaksOfModules(base) && (modulesChosen || (fromNothing && rows.some((r) => r?.kind === "policy" && (speaksOfModules(r.to) || speaksOfModules(r.from)))));
  const start = prev ?? (fromNothing || choseBefore ? NOTHING_ALLOWED : null);
  const lost = () => new Error(`which modules the owner chose for this agent, if any, was lost: also set --modules to what the owner wants now (${KIT_MODULES.join(", ")}; each one but research starts 24 hours later)`);
  if (!prev && (perTx === undefined || perDay === undefined)) {
    throw new Error("first time: set both --per-tx and --per-day (a USD amount, or \"none\")");
  }
  const nextChains = parseChains(chains);
  if (!prev && nextChains === undefined) throw new Error(`first time: set --chains (${CHAINS.join(", ")}): which chain(s) this agent may spend on`);
  const nextModules = parseModules(modules);
  // Limits that a repair kept can still be tightened without --modules: `modules` stays unwritten, so the choice stays lost and nothing under
  // a module opens. Anything that loosens, and new limits, wait for the owner to say which modules.
  const tightens = choseBefore && nextModules === undefined;
  if (tightens && !prev) throw lost();
  const cmp = choseBefore && !tightens ? { ...start, modules: ["research"] } : start;
  const pick = (v, key, fallback = null) => (v === undefined ? (prev?.[key] ?? fallback) : v);
  const next = {
    schema: POLICY_SCHEMA,
    set_at: iso(now),
    max_usd_per_tx: perTx === undefined ? prev.max_usd_per_tx : parseLimit(perTx, "--per-tx"),
    // Rolling 24 hours, not a calendar day.
    max_usd_per_day: perDay === undefined ? prev.max_usd_per_day : parseLimit(perDay, "--per-day"),
    // null = any recipient; a list = only these (lower-cased EVM, exact Solana).
    allow_recipients: allowRecipients === undefined ? (prev?.allow_recipients ?? null) : parseAllowlist(allowRecipients),
    // A v1 policy (no chains) keeps working on both chains; `status` says so.
    chains: pick(nextChains, "chains"),
    check_gate: pick(parseChoice(checkGate, CHECK_GATES, "--check-gate"), "check_gate"),
    approval: pick(parseChoice(approval, APPROVAL_MODES, "--approval"), "approval"),
    on_check_unavailable: pick(parseChoice(onCheckUnavailable, UNAVAILABLE_MODES, "--on-check-unavailable"), "on_check_unavailable"),
    // null = never chosen, which asks (purchasesAsk).
    purchase_approval: pick(parseChoice(purchases, PURCHASE_MODES, "--purchases"), "purchase_approval"),
  };
  // Written only once the owner set one.
  const caps = parseUnitCaps(unitCaps) ?? prev?.unit_caps;
  if (caps !== undefined) next.unit_caps = caps;
  // Written only once the owner chose modules: a policy that never did is unchanged, and every module is there.
  if (nextModules !== undefined || (prev && Object.hasOwn(prev, "modules"))) next.modules = nextModules ?? prev.modules;
  // Swaps: on unless the owner turned them off (`--swaps off`, or the older `--swap-slippage-bps off`).
  // The two caps are optional; "none" removes one (a raise).
  const swapsChoice = parseChoice(swaps, ["on", "off"], "--swaps");
  const bps = parseBps(swapSlippageBps);
  const trades = parseTrades(maxTradesPerDay);
  // Unchanged by a change to something else: a policy that had swaps off (explicitly, or a pre-v0.3 one that never had them on)
  // keeps them off until `--swaps on`. A first policy has them on. The key is always written, so "off" is never implied by absence.
  const before = prev;
  const off = swapsChoice === "off" || bps === "off" ? true : swapsChoice === "on" ? false : before ? !swapsEnabled(before) : false;
  next.swaps_off = off;
  // Bridges: on for a new policy, off for one written before v0.5 until the owner says so. The key is always written, so "off" is never implied by absence.
  const bridgesChoice = parseChoice(bridges, ["on", "off"], "--bridges");
  next.bridges_off = bridgesChoice === "off" ? true : bridgesChoice === "on" ? false : before ? !bridgesEnabled(before) : false;
  const nextBps = bps === "off" ? undefined : bps !== undefined ? bps : prev?.max_slippage_bps;
  const nextTrades = trades !== undefined ? trades : prev?.max_trades_per_day;
  if (Number.isInteger(nextBps)) next.max_slippage_bps = nextBps;
  if (Number.isInteger(nextTrades)) next.max_trades_per_day = nextTrades;
  // The optional network fee cap: written only while one is set, on every EVM chain.
  const gasCap = maxGasUsdPerTx === undefined ? prev?.max_gas_usd_per_tx : parseLimit(maxGasUsdPerTx, "--max-gas-usd-per-tx");
  if (typeof gasCap === "number") next.max_gas_usd_per_tx = gasCap;
  // Perps (Hyperliquid): off unless the owner turns them on, and no part has a default. A part is written only once the owner sets
  // it (absent = not set), and `perps_off` only once perps were ever mentioned, so a policy that never touched perps is unchanged.
  const perpsChoice = parseChoice(perps, ["on", "off"], "--perps");
  if (perpsChoice !== undefined || (prev && Object.hasOwn(prev, "perps_off"))) next.perps_off = perpsChoice === "on" ? false : perpsChoice === "off" ? true : !perpsOn(prev);
  const perpValues = {
    perp_markets: parsePerpsMarkets(perpMarkets),
    max_perp_notional_per_order: perpMaxOrder === undefined ? undefined : parseLimit(perpMaxOrder, "--perp-max-order"),
    max_perp_notional_per_day: perpMaxDay === undefined ? undefined : parseLimit(perpMaxDay, "--perp-max-day"),
    max_perp_leverage: parsePerpLeverage(perpMaxLeverage),
    max_perp_orders_per_day: parsePerpOrders(perpMaxOrdersPerDay),
  };
  for (const [k, v] of Object.entries(perpValues)) {
    const value = v !== undefined ? v : prev?.[k];
    if (value !== undefined) next[k] = value;
  }
  // Turning perps on needs every part chosen first (counting a value still waiting for its 24 hours): no defaults.
  if (perpsChoice === "on") {
    const asked = { ...fold(prev ?? {}, Infinity) };
    for (const [k, v] of Object.entries(perpValues)) if (v !== undefined) asked[k] = v;
    const missing = perpPartsMissing(asked);
    if (missing.length) throw new Error(`--perps on needs every perps limit set first (no defaults); also set: ${missing.join(" ")}. ${PERPS_SET_LINE.replaceAll("`", "")}`);
  }
  // Action tools on the kit's own MCP server (`mcp actions on|off`): off unless the owner turns them on; written only once mentioned.
  const mcpChoice = parseChoice(mcpActions, ["on", "off"], "mcp actions");
  if (mcpChoice !== undefined || (prev && Object.hasOwn(prev, "mcp_actions"))) next.mcp_actions = mcpChoice === undefined ? prev.mcp_actions === true : mcpChoice === "on";
  // "If a check can't run" only means something while a check can stop a spend. With the gate
  // off it is cleared, so status never shows a choice that does nothing (live test, 2026-10-09),
  // and turning the gate back on asks for it again (no default).
  if (!["no", "caution"].includes(next.check_gate)) next.on_check_unavailable = null;
  if (["no", "caution"].includes(next.check_gate) && !next.on_check_unavailable) {
    throw new Error(`with --check-gate on, also choose --on-check-unavailable allow|refuse: what to do when the check can't run (no default). Add it to the same command, for example: sato-agent policy set --check-gate ${next.check_gate} --on-check-unavailable refuse (or --on-check-unavailable allow).`);
  }
  const raises = raisesBetween(cmp, next);
  if (tightens && raises.length) throw lost();
  // A first policy takes effect at once, except perps: turning them on and each perps part wait 24 hours even in a new folder.
  const perpRaises = PARTS.filter((x) => x.key.startsWith("perp")).flatMap((x) => x.raise);
  if (!cmp) for (const r of raisesBetween(NOTHING_ALLOWED, next)) if (perpRaises.includes(r)) raises.push(r);
  // Which parts loosen. "purchases: ask -> auto" with no change to the purchase choice itself is the approval part's doing.
  const loosened = new Set();
  for (const r of raises) {
    const part = PARTS.find((x) => x.raise.includes(r));
    if (!part) continue;
    if (part.key === "purchases" && next.purchase_approval === cmp.purchase_approval) loosened.add("approval");
    else loosened.add(part.key);
  }
  // In a practice folder nothing is real, so turning the MCP action tools on there does not wait. Both marks are needed: the folder
  // says practice and so does the wallet sealed into it, so a real folder run with --practice keeps the wait.
  if (loosened.has("mcp_actions") && isPractice() && sealedWallet()?.practice === true) loosened.delete("mcp_actions");
  if (fromNothing) raises.unshift(FROM_NOTHING_RAISE);
  else if (!stored && recorded) raises.unshift("policy file was missing; compared with the last recorded policy");
  const touched = new Set(PARTS.filter((x) => x.opts.some((o) => opts[o] !== undefined)).map((x) => x.key));
  if (swapSlippageBps === "off") touched.add("swaps");
  const pending = { ...(prev?.pending ?? {}) };
  const out = { ...next };
  for (const part of PARTS) {
    if (loosened.has(part.key)) {
      const values = pickFields(next, part.fields);
      // Asking again for the same raise keeps its clock; anything else starts a new one.
      if (!(pending[part.key] && canon(pending[part.key].values) === canon(values))) pending[part.key] = { values, requested_at: iso(now), effective_at: iso(now + RAISE_DELAY_MS) };
      // (With no policy before, only a perps part can loosen, and it starts from "nothing allowed".)
      const from = cmp ?? NOTHING_ALLOWED;
      Object.assign(out, part.meet ? part.meet(next, from) : pickFields(from, part.fields));
    } else if (touched.has(part.key)) delete pending[part.key];
  }
  if (Object.keys(pending).length) out.pending = pending;
  else delete out.pending;
  const queued = pendingRaises(out).filter((q) => loosened.has(q.part));
  commitPolicy(policyFileText(out), {
    id: randomUUID(),
    ts: iso(now),
    kind: "policy",
    status: raises.length ? "raised" : "changed",
    raises,
    ...(queued.length ? { queued: queued.map(({ part, change, effective_at }) => ({ part, change, effective_at })) } : {}),
    from: base,
    to: out,
  });
  // The policy in force when this returns (a raise queued just now is not in it yet).
  return { policy: fold(out, Date.now()), raised: raises.length > 0, raises, queued, first: !cmp };
}

/**
 * A policy from before v0.6.0, as the upgrade seals it: nothing allowed now, and each part of the old policy queued for
 * `effectiveAt` (the end of the upgrade's pause). The owner gets the same limits when the pause ends, and `status` shows each one
 * as pending until then: no one can hand-write an older folder whose limits come back larger without being seen.
 */
export function queuedFromNothing(p, now, effectiveAt) {
  p = normalizePolicy(p);
  const raises = raisesBetween(NOTHING_ALLOWED, p);
  const parts = new Set(raises.map((r) => PARTS.find((x) => x.raise.includes(r))?.key).filter(Boolean));
  const out = { ...p, schema: p.schema ?? POLICY_SCHEMA };
  delete out.pending;
  const pending = {};
  for (const part of PARTS) {
    if (!parts.has(part.key)) continue;
    pending[part.key] = { values: pickFields(p, part.fields), requested_at: iso(now), effective_at: iso(effectiveAt) };
    Object.assign(out, part.meet ? part.meet(p, NOTHING_ALLOWED) : pickFields(NOTHING_ALLOWED, part.fields));
  }
  if (Object.keys(pending).length) out.pending = pending;
  return out;
}

/** Cancel every raise still waiting. Raises already in effect stay; tighten them with `policy set`. */
export function cancelPending({ now = Date.now() } = {}) {
  return withLedgerLock(() => cancelLocked(now));
}

function cancelLocked(now) {
  const { stored } = verifiedStored();
  const cur = fold(stored, now);
  const cancelled = pendingRaises(cur);
  if (!cancelled.length) return { policy: cur, cancelled };
  const out = { ...cur };
  delete out.pending;
  commitPolicy(policyFileText(out), { id: randomUUID(), ts: iso(now), kind: "policy", status: "cancelled", cancelled: cancelled.map(({ part, change, effective_at }) => ({ part, change, effective_at })), from: stored, to: out });
  return { policy: out, cancelled };
}

/**
 * The line that says which limits a pause was holding back: after the upgrade, the line (after the one that started the pause) that
 * queued the owner's older policy, written by the kit itself from a policy the owner had already set. After a restore or a repair,
 * none: any limits there were set during the pause, by whoever ran `policy set`, so they keep their 24 hours like any raise; unpause
 * then only ends the pause. Null when there is none.
 */
function heldBackLine(rows, pauseAt, cause) {
  if (cause !== "upgrade") return null;
  const from = Math.max(pauseAt, lastLedgerRepair(rows));
  for (let i = rows.length - 1; i > from; i--) {
    const r = rows[i];
    if (r?.kind === "policy" && r.status === "queued_at_upgrade" && r.to && typeof r.to === "object") return r;
  }
  return null;
}

/**
 * The most an approved `unpause` brings into force before its time, after the upgrade (owner ruling 2026-12-11, "Cap it C"). The kit
 * cannot prove the older record was written by the owner, so a limit above these (or `none`) comes in at the cap and the rest keeps
 * its own time. A per-day cap of $100 matches the per-day limits most owners set at init.
 */
export const UNPAUSE_MAX_USD_PER_TX = 25;
export const UNPAUSE_MAX_USD_PER_DAY = 100;
const UNPAUSE_CAPS = { per_tx: ["max_usd_per_tx", UNPAUSE_MAX_USD_PER_TX], per_day: ["max_usd_per_day", UNPAUSE_MAX_USD_PER_DAY] };
/**
 * Parts `unpause` never brings forward: who approves and how checks gate a spend keep their 24 hours. The recorded allowlist (even
 * "any") does come in, inside the USD cap (owner ruling 2026-12-11, "Yes, within the cap"). Nor do the perps parts: turning perps on
 * and each perps limit wait 24 hours even in a new folder, and no kit before v0.6.0 (the only older record an upgrade queues) had
 * perps, so a perps part in that record was not written by one; the perps notional is not under the USD cap either.
 */
const UNPAUSE_NEVER_EARLY = new Set(["unit_caps", "approval", "purchases", "check_gate", "modules", "mcp_actions", ...PARTS.filter((x) => x.key.startsWith("perp")).map((x) => x.key)]);

/**
 * What `unpause` would do now: end the pause in force and, after the upgrade, put in force at once the raises the pause was holding
 * back, as long as the policy that results is no looser than the older policy the upgrade queued: the USD limits only up to
 * UNPAUSE_MAX_USD_PER_TX / UNPAUSE_MAX_USD_PER_DAY (the rest stays pending at its own time), and never the parts in
 * UNPAUSE_NEVER_EARLY. After a restore or a repair nothing is brought forward. Any other waiting raise keeps its own clock. The
 * 24-hour total is never touched. Refused while anything is frozen (repair first). `{ paused: false }` when there is no pause.
 * `intent` is what the owner's approval binds: the wallet, the pause it ends and the exact policy that results.
 */
export function unpausePlan({ now = Date.now() } = {}) {
  return withLedgerLock(() => {
    const s = snapshot();
    if (s.problems.length) {
      throw new Refused([
        ...s.problems,
        { rule: "repair_first", limit: null, observed: null, message: "`unpause` ends a pause, never a freeze. Show the owner the message above; only the owner can ask for `sato-agent repair`. If the repair pauses spending, `unpause` can then end that pause, with the owner's approval." },
      ]);
    }
    const until = s.paused_until === null ? null : Date.parse(s.paused_until);
    if (until === null || now >= until) return { paused: false, now };
    const stored = s.policyText === null ? null : parsePolicyText(s.policyText);
    const before = stored ? fold(stored, now) : null;
    const line = heldBackLine(s.rows, s.pause_at, s.pause_cause);
    // Never looser than this: the limits the pause was holding back, every queued part in force. A v0.1 policy that never chose
    // its chains works on the two chains of that time, so that is what it is held to (null would let any chain through).
    const ceiling = line ? normalizePolicy(fold(line.to, Infinity)) : null;
    if (ceiling && !Array.isArray(ceiling.chains)) ceiling.chains = [...LEGACY_CHAINS];
    const applied = [];
    let after = before;
    if (before?.pending && ceiling) {
      after = { ...before };
      const pending = { ...before.pending };
      for (const part of PARTS) {
        const e = pending[part.key];
        if (!e?.values || typeof e.values !== "object" || UNPAUSE_NEVER_EARLY.has(part.key)) continue;
        let values = Object.fromEntries(part.fields.filter((f) => Object.hasOwn(e.values, f)).map((f) => [f, e.values[f]]));
        // A USD limit comes in at most at its cap; above it (or no limit), the full limit stays pending at its own time.
        let capped = null;
        if (UNPAUSE_CAPS[part.key]) {
          const [f, max] = UNPAUSE_CAPS[part.key];
          const want = values[f] ?? null;
          if (want === null || want > max) {
            values = { [f]: max };
            capped = max;
          }
          if (!higher(values[f], normalizePolicy(after)[f])) continue; // nothing to bring forward under the cap
        }
        // Looser than recorded, on its own or together with what is in force now (swaps on while a cap was removed): it keeps its own clock.
        if (raisesBetween(ceiling, { ...ceiling, ...values }).length) continue;
        const already = new Set(raisesBetween(ceiling, after));
        if (raisesBetween(ceiling, { ...after, ...values }).some((r) => !already.has(r))) continue;
        applied.push({ part: part.key, change: part.text(after, { ...after, ...values }), was_effective_at: e.effective_at ?? null, ...(capped === null ? {} : { capped_at: capped }) });
        Object.assign(after, values);
        if (capped === null) delete pending[part.key];
      }
      if (Object.keys(pending).length) after.pending = pending;
      else delete after.pending;
    }
    const intent = {
      cmd: "unpause",
      wallet: s.wallet ? `${s.wallet.evm} / ${s.wallet.solana}` : null,
      paused_until: s.paused_until,
      in_force_at_once: applied.map((a) => a.part),
      policy_sha256: after ? sha256(policyFileText(after)) : null,
    };
    return { paused: true, now, paused_until: s.paused_until, cause: s.pause_cause, paused_at: s.rows[s.pause_at]?.ts ?? null, wallet: s.wallet, before, after, applied, still_pending: pendingRaises(after), held_back_line: line ? { ts: line.ts ?? null, status: line.status ?? null } : null, stored, intent };
  });
}

/**
 * End the pause as `plan` (from unpausePlan) said, once the owner approved it with `code`: one step under the ledger lock. The plan is
 * worked out again first and must be the same, so nothing that changed in between is put in force unseen. Writes the policy (when a
 * part comes into force) and a chained `integrity` line, `status: "pause_ended"`, with what it ended, when, and the code it was
 * approved with. The 24-hour total is read from the ledger as before: nothing here changes it.
 */
export function endPause(plan, { code = null } = {}) {
  return withLedgerLock(() => {
    const again = unpausePlan({ now: plan.now });
    if (!again.paused) throw new PlainError("Spending is no longer paused. Nothing was changed.");
    if (JSON.stringify(again.intent) !== JSON.stringify(plan.intent)) {
      throw new PlainError("What `unpause` would do changed after the owner saw it (a limit or the pause changed). Nothing was changed. Run `sato-agent unpause` again and show the owner the new plan.");
    }
    const ts = iso(Date.now());
    if (again.applied.length) {
      commitPolicy(policyFileText(again.after), {
        id: randomUUID(),
        ts,
        kind: "policy",
        status: "unpaused",
        applied: again.applied.map(({ part, change, capped_at }) => ({ part, change, ...(capped_at === undefined ? {} : { capped_at }) })),
        from: again.stored,
        to: again.after,
      });
    }
    const row = appendRow({
      id: randomUUID(),
      ts,
      kind: "integrity",
      status: PAUSE_ENDED,
      ended_pause_until: again.paused_until,
      cause: again.cause,
      by: "owner approval",
      approved_with: code,
      ...(again.wallet ? { wallet: again.wallet } : {}),
      in_force_at_once: again.applied.map(({ part, change, capped_at }) => ({ part, change, ...(capped_at === undefined ? {} : { capped_at }) })),
    });
    return { ended: true, ended_at: ts, ...again, row };
  });
}

/** The chains this policy allows (a v1 policy with no `chains` allows both). */
export const allowedChains = (policy) => (policy && Array.isArray(policy.chains) ? policy.chains : LEGACY_CHAINS);

/**
 * Which EVM chain a command is about when the owner may have chosen several: `requested` (`--chain`) if given, else the owner's one
 * EVM chain that has `feature` (a registry feature: "register", "swap", ...; none = any EVM chain). A bot that works on two EVM
 * chains must say which; one that works on no EVM chain, or has no policy yet, gets the default (Base), as in v0.3.
 * Throws a plain Error (a usage problem) or Refused (the owner's choices, or the chain, rule it out).
 */
export function evmChainFor(requested, feature, policy = loadPolicy()) {
  const has = (k) => isEvm(k) && (feature === undefined || hasFeature(k, feature));
  const chains = policy && Array.isArray(policy.chains) ? policy.chains : null;
  const wanted = requested === undefined || requested === null ? undefined : String(requested).toLowerCase();
  if (wanted !== undefined) {
    if (!isEvm(wanted)) throw new Error(`--chain must be ${orList(evmChainKeys())} here`);
    if (!has(wanted)) throw new Refused([{ rule: "chain_no_feature", limit: chainsWith(feature), observed: wanted, message: `${reasonFor(wanted, capabilityOfFeature(feature))}; ${feature} works on ${labelList(chainsWith(feature).filter(isEvm))}` }]);
    if (chains && !chains.includes(wanted)) throw new Refused([{ rule: "chain_not_allowed", limit: chains, observed: wanted, message: `this agent is set to work on ${chains.join(" and ")} only` }]);
    return wanted;
  }
  if (!chains) return DEFAULT_EVM_CHAIN;
  const mine = chains.filter(isEvm);
  const usable = mine.filter(has);
  if (usable.length === 1) return usable[0];
  if (usable.length > 1) throw new Error(`this agent works on ${labelList(usable)}: say which with --chain ${usable.join("|")}`);
  if (mine.length) throw new Refused([{ rule: "chain_no_feature", limit: chainsWith(feature), observed: mine, message: `${feature} is not available on ${labelList(mine)}; it works on ${labelList(chainsWith(feature).filter(isEvm))}` }]);
  return DEFAULT_EVM_CHAIN; // an agent with no EVM chain: the command's own check says so
}

/**
 * Check one spend against the limits. Returns the refusals (empty = allowed).
 * Each refusal names the rule, the limit and what was observed.
 */
export function evaluate(policy, spend, spent) {
  const { to, chain, kind, slippage_bps } = spend;
  // A token with no price (a send of an ordinary token) counts $0: the limits cannot measure it, and it is never refused for lacking a price.
  // The chain's pinned wrapped BTC is NOT such a token: its sends carry a real USD figure from the BTC/USD feed (src/chains.js `wrappedBtc`).
  const usd = spend.unpriced === true ? 0 : spend.usd;
  const s = typeof spent === "number" ? { usd: spent, unreadable: [] } : spent;
  // An unreadable ledger line, or a ledger, policy or wallet that does not match its seal, stops everything before any other
  // rule (a deleted policy.json is "tampered", not "not set yet"); so does a pause after a repair or a restore.
  const stops = [
    ...(s.unreadable.length ? [{ rule: "ledger_unreadable", limit: null, observed: s.unreadable, message: `the spend ledger has unreadable line(s) ${s.unreadable.join(", ")}; spending is stopped until the owner looks at ${paths.ledger()}` }] : []),
    ...(s.frozen ?? []),
  ];
  if (stops.length) return stops;
  if (s.paused_until) return [pauseRefusal({ paused_until: s.paused_until, pause_cause: s.pause_cause }, 0)];
  if (!policy) {
    return [{ rule: "limits_not_set", limit: null, observed: null, message: "no spending limits are set yet: the owner runs `sato-agent policy set --chains <" + CHAINS_USAGE + "> --per-tx <usd|none> --per-day <usd|none>`" }];
  }
  // A field of a shape the kit never writes (a limit as text, a list that is not a list) is refused, never read as "no limit".
  const malformed = policyShapeProblems(policy);
  if (malformed.length) return [{ rule: "policy_invalid", limit: null, observed: malformed, message: `the limits file has fields the kit never writes (${malformed.join(", ")}); nothing is spent until the owner asks for \`sato-agent repair\`` }];
  const out = [];
  if (!Array.isArray(policy.chains)) {
    // A v0.1.0 policy never chose its chains. No default: choose before spending.
    return [{ rule: "chains_not_set", limit: null, observed: null, message: "choose which chain(s) this agent may spend on: `sato-agent policy set --chains <" + CHAINS_USAGE + ">`" }];
  }
  if (chain && !allowedChains(policy).includes(chain)) {
    out.push({ rule: "chain_not_allowed", limit: allowedChains(policy), observed: chain, message: `this agent is set to work on ${allowedChains(policy).join(" and ")} only` });
  }
  if (!(usd > 0) && spend.unpriced !== true) out.push({ rule: "amount", limit: ">0", observed: usd, message: "amount must be positive" });
  if (policy.max_usd_per_tx !== null && usd > policy.max_usd_per_tx) {
    out.push({ rule: "max_usd_per_tx", limit: policy.max_usd_per_tx, observed: usd, message: `over the per-transaction limit of $${policy.max_usd_per_tx}` });
  }
  // Compared in whole micro-dollars, so a spend that exactly reaches the limit is allowed.
  // The limit is rounded DOWN (a hand-edited policy with more decimals can only get stricter).
  if (policy.max_usd_per_day !== null && micro(s.usd) + micro(usd) > Math.floor(policy.max_usd_per_day * 1e6 + 1e-7)) {
    out.push({
      rule: "max_usd_per_day",
      limit: policy.max_usd_per_day,
      observed: round(s.usd + usd),
      message: `would bring the last 24 hours to $${round(s.usd + usd)}, over the limit of $${policy.max_usd_per_day} ($${round(s.usd)} already spent)${s.older_unfinished_usd > 0 ? `; $${round(Math.min(s.older_unfinished_usd, s.usd))} of that is from spends more than 24 hours old whose outcome is not known, which count until resolved (\`sato-agent reconcile\`, or see \`sato-agent holds\`)` : ""}`,
    });
  }
  // A swap pays a pinned router and the output comes back to the agent itself, and a bridge pays a pinned contract and the funds go to
  // the agent's own address on its other chain, so the payee allowlist does not apply to either; their own caps below do.
  if (kind !== "swap" && kind !== "bridge" && Array.isArray(policy.allow_recipients) && to && !policy.allow_recipients.map(norm).includes(norm(to))) {
    out.push({ rule: "allow_recipients", limit: policy.allow_recipients, observed: to, message: "recipient is not on the allowlist" });
  }
  if (kind === "swap") {
    if (!swapsEnabled(policy)) {
      out.push({ rule: "swaps_not_enabled", limit: null, observed: null, message: "the owner turned swaps off; they turn them back on with `sato-agent policy set --swaps on`" });
    } else {
      if (slippage_bps !== undefined && Number.isInteger(policy.max_slippage_bps) && slippage_bps > policy.max_slippage_bps) {
        out.push({ rule: "max_slippage_bps", limit: policy.max_slippage_bps, observed: slippage_bps, message: `slippage of ${slippage_bps} bps is over the owner's cap of ${policy.max_slippage_bps} bps` });
      }
      if (Number.isInteger(policy.max_trades_per_day) && (s.swaps ?? 0) + 1 > policy.max_trades_per_day) {
        out.push({ rule: "max_trades_per_day", limit: policy.max_trades_per_day, observed: (s.swaps ?? 0) + 1, message: `would be swap number ${(s.swaps ?? 0) + 1} in the last 24 hours; the owner's cap is ${policy.max_trades_per_day}${s.older_unfinished_swaps > 0 ? `. Swaps in that count that are older than 24 hours, with an unknown outcome: ${s.older_unfinished_swaps}. They count until resolved (\`sato-agent holds\`)` : ""}` });
      }
    }
  }
  if (kind === "bridge" && !bridgesEnabled(policy)) {
    out.push({ rule: "bridges_not_enabled", limit: null, observed: null, message: "bridges are off for this agent; the owner turns them on with `sato-agent policy set --bridges on`" });
  }
  return out;
}

const round = (n) => Math.round(n * 1e6) / 1e6;
const micro = (n) => Math.round(n * 1e6);
