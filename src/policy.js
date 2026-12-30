// The owner's choices: spending limits, which chain(s) this agent works on,
// whether a Sato Hub check can stop a spend, and whether the agent asks first.
// Every one of them is optional. A limit nobody set is no limit: the kit spends
// what it is asked to spend, on any chain it supports, and it has no cap of its
// own. A limit the owner sets applies from that moment.
//
// A limit of `null` means "no limit", and so does one that was never set.
//
// What these choices are, honestly: settings, enforced by this program, on the
// same computer that holds the key. They stop mistakes, loops, bad quotes and an
// agent that follows its rules. Every change takes effect at once, up or down,
// and a change that lets the agent do MORE (a raise) is recorded as one in the
// ledger, so the owner can see it. The files are sealed (src/integrity.js), so a
// hand edit freezes spending instead of slipping past that record. An agent that
// can run the kit's commands can also raise a limit, and a program that takes
// full control of this computer can sign without the kit. The hard bound is what
// the owner funds the wallet with: fund it like a spending account.

import { isAddress as isEvmAddress } from "viem";
import { isAddress as isSolanaAddress } from "@solana/kit";
import { randomUUID } from "node:crypto";
import { paths, readJson } from "./store.js";
import { DEFAULT_EVM_CHAIN, chainKeys, chainsWith, evmChainKeys, hasFeature, isEvm, labelList, labelOf, orList } from "./chains.js";
import { Refused } from "./errors.js";
import { capabilityOfFeature, reasonFor } from "./coverage/chains.js";
import { KIT_MODULES, modulesOf, parseModules, speaksOfModules, validModules } from "./modules.js";
import { commitPolicy, lastRecordedPolicy, policyFileText, snapshot, withLedgerLock } from "./integrity.js";

export { Refused } from "./errors.js";

export const POLICY_SCHEMA = "sato-agent.policy/v2";
// The chains an owner can choose: every chain in the registry (src/chains.js).
export const CHAINS = chainKeys();
/** How `--chains` is written in a message: one chain of the registry, or a comma-separated list ("base|bnb|...|base,bnb,..."). */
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
export const purchasesAsk = (p) => p?.purchase_approval !== "auto" || (p?.approval === "ask" && p.approval_from !== "mcp");
// A trade the kit flagged (a price off its reference, a wide slippage limit, a thin market): "ask" (the default, also when unset)
// shows what was found and waits for the owner's yes; "auto" goes ahead and records the same warnings with the trade.
export const TRADE_WARNING_MODES = ["ask", "auto"];

/** True when a flagged trade waits for the owner's yes: unless they chose "auto" here, and always when they are asked before every spend. */
export const tradeWarningsAsk = (p) => p?.trade_warnings !== "auto" || p?.approval === "ask";

/**
 * The action tools of `sato-agent mcp` (src/mcp/actions.js) are offered unless the owner turned them off. A stored `false` is always an
 * owner's choice: no version of the kit wrote the field before the owner used `mcp actions on|off`.
 */
export const mcpActionsOn = (p) => p?.mcp_actions !== false;

/**
 * True when a spend through an action tool waits for the owner's yes because the owner has not chosen: neither `approval`, nor to turn
 * the action tools on themselves (`mcp actions on`, approved by them: a stored `true`, which acts inside the limits as it always did).
 * Practice is play money, so it does not ask on this default.
 */
export const mcpAsks = (p) => (p?.approval ?? null) === null && p?.mcp_actions !== true && process.env.SATO_AGENT_PRACTICE !== "1";

/**
 * The policy a command the MCP server started goes by (src/mcp/invoke.js sets the variable): the owner's, asking first where mcpAsks()
 * says so. `approval_from` marks that the "ask" is this default, so a purchase the owner automated stays automated. Never written.
 */
const throughMcp = (p) => (process.env.SATO_AGENT_MCP === "1" && mcpAsks(p) ? { ...(p ?? {}), approval: "ask", approval_from: "mcp" } : p);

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

/** `--chains base,solana`: only these. `--chains all`: every chain the kit supports (null), as when it was never set. */
export function parseChains(raw) {
  if (raw === undefined) return undefined;
  const list = [...new Set(String(raw).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean))];
  if (list.length === 1 && list[0] === "all") return null;
  if (!list.length || list.some((c) => !CHAINS.includes(c))) throw new Error(`--chains must be one or more of: ${CHAINS.join(", ")} (comma-separated), or "all"`);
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

/** The policy in force now, or null when the owner has set nothing (no limits: the agent may spend). */
export function loadPolicy({ unverified = false } = {}) {
  // For display only (status, policy show, address): the file as it is, even when it no longer matches its seal.
  if (unverified) return fold(readJson(paths.policy()));
  // Everything that decides a spend reads policy.json once, under the ledger lock, and only if it matches its seal: a file
  // swapped in for a moment (approval: auto, the gate off) is refused, never acted on.
  const s = snapshot();
  const bad = s.problems.filter((p) => p.rule === "policy_tampered");
  if (bad.length) throw new Refused(bad);
  return throughMcp(s.policyText === null ? null : fold(parsePolicyText(s.policyText)));
}

function parsePolicyText(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Refused([{ rule: "policy_unreadable", limit: null, observed: null, message: "the limits file (policy.json) cannot be read; nothing is spent until the owner looks" }]);
  }
}

/**
 * A policy file from before v0.8 can hold raises the owner asked for that were still waiting (`pending`). Nothing waits any more, so
 * they are in force as soon as the file is read. An entry that is not one the kit writes is dropped.
 */
export function fold(p) {
  if (!p || typeof p !== "object" || !Object.hasOwn(p, "pending")) return p;
  const { pending, ...out } = p;
  for (const [key, e] of Object.entries(pending && typeof pending === "object" ? pending : {})) {
    const part = PARTS.find((x) => x.key === key);
    if (part && e && e.values && typeof e.values === "object") for (const f of part.fields) if (Object.hasOwn(e.values, f)) out[f] = e.values[f];
  }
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
  if (!oneOf(n.trade_warnings, TRADE_WARNING_MODES)) bad.push("trade_warnings");
  for (const k of ["swaps_off", "bridges_off", "perps_off"]) if (!(n[k] === undefined || typeof n[k] === "boolean")) bad.push(k);
  // Perps: a part that is missing or null is no limit, as everywhere else in this file.
  if (!(n.perp_markets === undefined || n.perp_markets === null || (stringList(n.perp_markets) && n.perp_markets.every((m) => PERP_MARKET.test(m))))) bad.push("perp_markets");
  for (const k of ["max_perp_notional_per_order", "max_perp_notional_per_day"]) if (!(n[k] === undefined || isLimit(n[k]))) bad.push(k);
  for (const k of ["max_perp_leverage", "max_perp_orders_per_day"]) if (!isCount(n[k])) bad.push(k);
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
  if (Array.isArray(prev.chains) && (next.chains ?? CHAINS).some((c) => !prev.chains.includes(c))) r.push("chains widened");
  // Modules (src/modules.js): never chosen means all of them, so a first choice is a tightening and another module after it is a raise.
  if (modulesOf(next).some((m) => !modulesOf(prev).includes(m))) r.push("modules widened");
  // Gates order strictest-last; a move toward "off" (or unset) loosens.
  if (looser(["off", "no", "caution"], next.check_gate, prev.check_gate)) r.push("check_gate loosened");
  if (prev.approval === "ask" && next.approval !== "ask") r.push("approval: ask -> auto");
  // Unset means "ask", so unset -> auto is a raise too.
  if (purchasesAsk(prev) && !purchasesAsk(next)) r.push("purchases: ask -> auto");
  if (tradeWarningsAsk(prev) && !tradeWarningsAsk(next)) r.push("trade warnings: ask -> auto");
  // Unset counts as "refuse" (gateRefusals fails closed), so unset -> allow is a raise too. It only means something while a
  // gate is on before and after: turning a gate on from "off" never lets the agent do more, whatever it does when a check can't run.
  const gateOn = (p) => p.check_gate === "no" || p.check_gate === "caution";
  if (gateOn(prev) && gateOn(next) && (prev.on_check_unavailable ?? "refuse") === "refuse" && next.on_check_unavailable === "allow") r.push("on_check_unavailable: refuse -> allow");
  // Swaps: turning them on, removing or raising a cap all let the agent do more.
  if (swapsEnabled(next) && !swapsEnabled(prev)) r.push("swaps turned on");
  // Bridges (v0.5): turning them on lets the agent do more.
  if (bridgesEnabled(next) && !bridgesEnabled(prev)) r.push("bridges turned on");
  // The optional cap on one transaction's network fee: raising or removing it is a raise.
  if (typeof prev.max_gas_usd_per_tx === "number" && !(typeof next.max_gas_usd_per_tx === "number" && next.max_gas_usd_per_tx <= prev.max_gas_usd_per_tx)) r.push("max_gas_usd_per_tx");
  // Action tools on `sato-agent mcp`: an MCP host can then ask for spends, inside every other limit.
  if (mcpActionsOn(next) && !mcpActionsOn(prev)) r.push("mcp actions turned on");
  // Whether swaps are on or not: the slippage cap also bounds a perps order, and a cap loosened while swaps are off is loose once they are on.
  if (Number.isInteger(prev.max_slippage_bps) && !(Number.isInteger(next.max_slippage_bps) && next.max_slippage_bps <= prev.max_slippage_bps)) r.push("max_slippage_bps");
  if (Number.isInteger(prev.max_trades_per_day) && !(Number.isInteger(next.max_trades_per_day) && next.max_trades_per_day <= prev.max_trades_per_day)) r.push("max_trades_per_day");
  // Perps (Hyperliquid): turning them on, another market, and a higher or removed limit let the agent do more, whether perps are on yet
  // or not. A limit never set is no limit, so setting one for the first time is no raise.
  if (perpsOn(next) && !perpsOn(prev)) r.push("perps turned on");
  if (Array.isArray(prev.perp_markets) && !(Array.isArray(next.perp_markets) && next.perp_markets.every((m) => prev.perp_markets.includes(m)))) r.push("perp_markets widened");
  for (const k of ["max_perp_notional_per_order", "max_perp_notional_per_day", "max_perp_leverage", "max_perp_orders_per_day"]) if ((next[k] ?? Infinity) > (prev[k] ?? Infinity)) r.push(k);
  return r;
}

// ---------- perps (Hyperliquid) ----------
/** A Hyperliquid perp market name on the main perp DEX, as Hyperliquid writes it (BTC, ETH, kPEPE): letters and digits only. */
export const PERP_MARKET = /^[A-Za-z0-9]{1,20}$/;
/** Each perps limit, its policy field and how the flag that sets it is written. Every one is optional. */
export const PERP_PARTS = Object.freeze([
  { field: "perp_markets", flag: "--perp-markets", form: "<BTC,ETH,...|any>" },
  { field: "max_perp_notional_per_order", flag: "--perp-max-order", form: "<usd|none>" },
  { field: "max_perp_notional_per_day", flag: "--perp-max-day", form: "<usd|none>" },
  { field: "max_perp_leverage", flag: "--perp-max-leverage", form: "<n|none>" },
  { field: "max_perp_orders_per_day", flag: "--perp-max-orders-per-day", form: "<n|none>" },
]);

/** Perps (Hyperliquid) are on unless the owner turned them off, also with no policy yet. Trading needs the owner's setup on Hyperliquid first (`perps enable`). */
export const perpsOn = (p) => p?.perps_off !== true;

/** Perps can be used under this policy: they are on. No limit is needed first. */
export const perpsEnabled = perpsOn;

/** The flags of the perps limits this policy does not have: never set, or "none". */
export const perpPartsMissing = (p) => PERP_PARTS.filter(({ field }) => (p?.[field] ?? null) === null).map(({ flag }) => flag);

/** The one command that sets perps up (and turns them on again), and the one that adds, changes or removes a perps limit (BTC and ETH show the form; the kit picks nothing). */
export const PERPS_ON_COMMAND = "sato-agent perps enable";
export const PERPS_SET_COMMAND = `sato-agent policy set ${PERP_PARTS.map((x) => `${x.flag} ${x.form}`).join(" ")}`;

/**
 * Every limit an owner can set, in one list, so a refusal and the notice after an upgrade name the same commands: the policy field, the
 * limit in words, the flags that change it and the ones that remove it. A `<...>` in `change` is for the owner to fill in.
 */
export const OWNER_LIMITS = Object.freeze([
  { field: "max_usd_per_tx", say: (v) => `$${v} per transaction`, change: "--per-tx <usd>", remove: "--per-tx none" },
  { field: "max_usd_per_day", say: (v) => `$${v} per 24 hours`, change: "--per-day <usd>", remove: "--per-day none" },
  { field: "allow_recipients", say: (v) => `pays only these addresses: ${v.join(", ") || "none"}`, change: "--allow <every address on it, comma-separated>", remove: "--allow any" },
  { field: "chains", say: (v) => `works only on ${v.join(", ") || "no chain"}`, change: "--chains <every chain on it, comma-separated>", remove: "--chains all" },
  { field: "modules", say: (v) => `uses only these modules: ${v.join(", ")}`, change: "--modules <every module on it, comma-separated>", remove: `--modules ${KIT_MODULES.join(",")}` },
  { field: "unit_caps", say: (v) => `caps in token units: ${unitCapsText(v)}`, change: "--unit-cap <chain>:<token>:<per send|none>:<per 24 hours>", remove: "--unit-cap none" },
  { field: "max_gas_usd_per_tx", say: (v) => `$${v} of network fee per transaction`, change: "--max-gas-usd-per-tx <usd>", remove: "--max-gas-usd-per-tx none" },
  { field: "max_slippage_bps", say: (v) => `${v} bps of slippage, on swaps and perp orders`, change: "--swap-slippage-bps <1-9999>", remove: "--swap-slippage-bps none" },
  { field: "max_trades_per_day", say: (v) => `${v} swaps per 24 hours`, change: "--max-trades-per-day <n>", remove: "--max-trades-per-day none" },
  { field: "perp_markets", say: (v) => `perps only on ${v.join(", ") || "no market"}`, change: "--perp-markets <BTC,ETH,...>", remove: "--perp-markets any" },
  { field: "max_perp_notional_per_order", say: (v) => `$${v} per perp order`, change: "--perp-max-order <usd>", remove: "--perp-max-order none" },
  { field: "max_perp_notional_per_day", say: (v) => `$${v} of perps opened per 24 hours`, change: "--perp-max-day <usd>", remove: "--perp-max-day none" },
  { field: "max_perp_leverage", say: (v) => `${v}x perp leverage`, change: "--perp-max-leverage <n>", remove: "--perp-max-leverage none" },
  { field: "max_perp_orders_per_day", say: (v) => `${v} perp orders per 24 hours`, change: "--perp-max-orders-per-day <n>", remove: "--perp-max-orders-per-day none" },
].map((x) => Object.freeze({ ...x, change: `sato-agent policy set ${x.change}`, remove: `sato-agent policy set ${x.remove}` })));

/** The end of every refusal by a limit of the owner's: whose limit it is, and the commands that change it and remove it. */
export function limitHelp(field) {
  const l = OWNER_LIMITS.find((x) => x.field === field);
  return `The owner set this limit, and only the owner decides whether it changes. To change it: \`${l.change}\`. To remove it: \`${l.remove}\``;
}

/** Which perps limits the owner set, and how to add one, in one or two sentences. */
export function perpsLimitsText(p) {
  const how = `The owner can add, change or remove any of them at any time, each on its own: \`${PERPS_SET_COMMAND}\``;
  const set = PERP_PARTS.filter(({ field }) => (p?.[field] ?? null) !== null);
  if (!set.length) return `Limits are optional, and no perps limits are set: the agent may open any market, size and leverage Hyperliquid allows. ${how}`;
  const text = { perp_markets: (v) => `markets ${v.join(", ") || "none"}`, max_perp_notional_per_order: (v) => `$${v} an order`, max_perp_notional_per_day: (v) => `$${v} opened in 24 hours`, max_perp_leverage: (v) => `${v}x leverage`, max_perp_orders_per_day: (v) => `${v} orders in 24 hours` };
  return `Perps limits: ${set.map(({ field }) => text[field](p[field])).join("; ")}. ${how}`;
}

/** Why perps cannot be used under this policy, as refusals (empty = they can): the owner turned them off. */
export function perpsRefusals(p) {
  if (perpsOn(fold(p))) return [];
  return [{ rule: "perps_not_enabled", limit: null, observed: null, message: `the owner turned perps off for this agent. Only the owner can ask to turn them on again: \`${PERPS_ON_COMMAND}\`` }];
}

/**
 * For `perps setup`, which hands the owner's perps values to setPolicy: whether they change anything the policy does not already have,
 * read with the same parsers.
 */
export function perpsChange({ perpMarkets, perpMaxOrder, perpMaxDay, perpMaxLeverage, perpMaxOrdersPerDay, swapSlippageBps }, p) {
  const now = fold(p ?? {});
  const given = {
    perp_markets: parsePerpsMarkets(perpMarkets),
    max_perp_notional_per_order: perpMaxOrder === undefined ? undefined : parseLimit(perpMaxOrder, "--perp-max-order"),
    max_perp_notional_per_day: perpMaxDay === undefined ? undefined : parseLimit(perpMaxDay, "--perp-max-day"),
    max_perp_leverage: parsePerpLeverage(perpMaxLeverage),
    max_perp_orders_per_day: parsePerpOrders(perpMaxOrdersPerDay),
    max_slippage_bps: parseBps(swapSlippageBps),
  };
  if (given.max_slippage_bps === "off") throw new Error("perps setup takes --swap-slippage-bps as a number from 1 to 9999, or \"none\": it is also the cap on how far a perp order may move from the price");
  return Object.entries(given).some(([k, v]) => v !== undefined && canon(v) !== canon(now[k] ?? null));
}

function parsePerpsMarkets(raw) {
  if (raw === undefined) return undefined;
  if (/^(any|none)$/i.test(String(raw).trim())) return null; // no list: any market Hyperliquid has
  const list = [...new Set(String(raw).split(",").map((s) => s.trim()).filter(Boolean))];
  if (!list.length || list.some((m) => !PERP_MARKET.test(m))) throw new Error("--perp-markets must be one or more Hyperliquid perp market names as Hyperliquid writes them, comma-separated (like BTC,ETH), or \"any\"");
  return list.sort();
}

function parsePerpLeverage(raw) {
  if (raw === undefined) return undefined;
  if (typeof raw === "string" && raw.toLowerCase() === "none") return null;
  if (typeof raw !== "string" || !/^\d{1,6}$/.test(raw) || Number(raw) < 1) throw new Error("--perp-max-leverage must be a whole number (1 = no leverage), or \"none\" for no limit of yours; each market also has Hyperliquid's own maximum");
  return Number(raw);
}

function parsePerpOrders(raw) {
  if (raw === undefined) return undefined;
  if (typeof raw === "string" && raw.toLowerCase() === "none") return null;
  if (typeof raw !== "string" || !/^\d+$/.test(raw) || Number(raw) < 1) throw new Error("--perp-max-orders-per-day must be a whole number of perp orders per 24 hours (1 or more), or \"none\"");
  return Number(raw);
}

/**
 * Swaps are on unless the owner turned them off (`policy set --swaps off`). The slippage and trades-per-24h caps are optional, and
 * enforced when set.
 */
export const swapsEnabled = (p) => p?.swaps_off !== true;

/**
 * Bridges (a move of the agent's own funds from one of its chains to another, through deBridge) are on unless the owner turned them
 * off (`policy set --bridges off`). The same limits (per transaction, per 24 hours) apply as for a swap.
 */
export const bridgesEnabled = (p) => p?.bridges_off !== true;

function parseBps(raw) {
  if (raw === undefined) return undefined;
  if (raw === "off") return "off";
  if (raw === "none") return null;
  // Any figure under 100%: how much slippage is too much is the owner's to say.
  if (typeof raw !== "string" || !/^\d{1,4}$/.test(raw) || Number(raw) < 1) throw new Error("--swap-slippage-bps must be a whole number from 1 to 9999 (basis points; 50 = 0.5%), \"none\" for no cap, or \"off\" to turn swaps off");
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
const leverageText = (v) => (Number.isInteger(v) ? `${v}x` : "no limit");
const countText = (v) => (Number.isInteger(v) ? String(v) : "no limit");
/**
 * The parts of the policy a raise can loosen, with the fields each covers. `raise` names the raisesBetween() lines that belong to it,
 * and `text` says the change in the owner's words.
 */
export const PARTS = [
  { key: "per_tx", fields: ["max_usd_per_tx"], opts: ["perTx"], raise: ["max_usd_per_tx"], text: (c, n) => `per transaction: ${limitText(c.max_usd_per_tx)} → ${limitText(n.max_usd_per_tx)}` },
  { key: "per_day", fields: ["max_usd_per_day"], opts: ["perDay"], raise: ["max_usd_per_day"], text: (c, n) => `per 24 hours: ${limitText(c.max_usd_per_day)} → ${limitText(n.max_usd_per_day)}` },
  {
    key: "recipients",
    fields: ["allow_recipients"],
    opts: ["allowRecipients"],
    raise: ["allow_recipients removed", "allow_recipients widened"],
    text: (c, n) => `recipients: ${listText(c.allow_recipients)} → ${listText(n.allow_recipients)}`,
  },
  {
    key: "unit_caps",
    fields: ["unit_caps"],
    opts: ["unitCaps"],
    raise: ["unit_caps widened"],
    text: (c, n) => `unit caps: ${unitCapsText(c.unit_caps)} → ${unitCapsText(n.unit_caps)}`,
  },
  {
    key: "chains",
    fields: ["chains"],
    opts: ["chains"],
    raise: ["chains widened"],
    text: (c, n) => `chains: ${listText(c.chains)} → ${listText(n.chains)}`,
  },
  {
    key: "modules",
    fields: ["modules"],
    opts: ["modules"],
    raise: ["modules widened"],
    text: (c, n) => `modules: ${listText(modulesOf(c))} → ${listText(modulesOf(n))}`,
  },
  { key: "check_gate", fields: ["check_gate", "on_check_unavailable"], opts: ["checkGate", "onCheckUnavailable"], raise: ["check_gate loosened", "on_check_unavailable: refuse -> allow"], text: (c, n) => `Sato Hub checks: ${gateText(c)} → ${gateText(n)}` },
  { key: "approval", fields: ["approval"], opts: ["approval"], raise: ["approval: ask -> auto"], text: (c, n) => `approval: ${c.approval ?? "auto"} → ${n.approval ?? "auto"}` },
  { key: "purchases", fields: ["purchase_approval"], opts: ["purchases"], raise: ["purchases: ask -> auto"], text: (c, n) => `purchases: ${c.purchase_approval ?? "ask"} → ${n.purchase_approval ?? "ask"}` },
  { key: "trade_warnings", fields: ["trade_warnings"], opts: ["tradeWarnings"], raise: ["trade warnings: ask -> auto"], text: (c, n) => `trade warnings: ${c.trade_warnings ?? "ask"} → ${n.trade_warnings ?? "ask"}` },
  { key: "swaps", fields: ["swaps_off"], opts: ["swaps"], raise: ["swaps turned on"], text: () => "swaps: off → on" },
  { key: "slippage", fields: ["max_slippage_bps"], opts: ["swapSlippageBps"], raise: ["max_slippage_bps"], text: (c, n) => `swap slippage cap: ${c.max_slippage_bps ?? "none"} bps → ${Number.isInteger(n.max_slippage_bps) ? `${n.max_slippage_bps} bps` : "no cap"}` },
  { key: "trades", fields: ["max_trades_per_day"], opts: ["maxTradesPerDay"], raise: ["max_trades_per_day"], text: (c, n) => `swaps per 24 hours: ${c.max_trades_per_day ?? "no cap"} → ${Number.isInteger(n.max_trades_per_day) ? n.max_trades_per_day : "no cap"}` },
  { key: "gas", fields: ["max_gas_usd_per_tx"], opts: ["maxGasUsdPerTx"], raise: ["max_gas_usd_per_tx"], text: (c, n) => `network fee cap per transaction: ${typeof c.max_gas_usd_per_tx === "number" ? `$${c.max_gas_usd_per_tx}` : "no cap"} → ${typeof n.max_gas_usd_per_tx === "number" ? `$${n.max_gas_usd_per_tx}` : "no cap"}` },
  { key: "bridges", fields: ["bridges_off"], opts: ["bridges"], raise: ["bridges turned on"], text: () => "bridges: off → on" },
  { key: "mcp_actions", fields: ["mcp_actions"], opts: ["mcpActions"], raise: ["mcp actions turned on"], text: () => "MCP action tools: off → on" },
  { key: "perps", fields: ["perps_off"], opts: ["perps"], raise: ["perps turned on"], text: () => "perps: off → on" },
  {
    key: "perp_markets",
    fields: ["perp_markets"],
    opts: ["perpMarkets"],
    raise: ["perp_markets widened"],
    text: (c, n) => `perp markets: ${listText(c.perp_markets)} → ${listText(n.perp_markets)}`,
  },
  { key: "perp_order", fields: ["max_perp_notional_per_order"], opts: ["perpMaxOrder"], raise: ["max_perp_notional_per_order"], text: (c, n) => `perp notional per order: ${limitText(c.max_perp_notional_per_order)} → ${limitText(n.max_perp_notional_per_order)}` },
  { key: "perp_day", fields: ["max_perp_notional_per_day"], opts: ["perpMaxDay"], raise: ["max_perp_notional_per_day"], text: (c, n) => `perp notional opened per 24 hours: ${limitText(c.max_perp_notional_per_day)} → ${limitText(n.max_perp_notional_per_day)}` },
  { key: "perp_leverage", fields: ["max_perp_leverage"], opts: ["perpMaxLeverage"], raise: ["max_perp_leverage"], text: (c, n) => `perp leverage: ${leverageText(c.max_perp_leverage)} → ${leverageText(n.max_perp_leverage)}` },
  { key: "perp_orders", fields: ["max_perp_orders_per_day"], opts: ["perpMaxOrdersPerDay"], raise: ["max_perp_orders_per_day"], text: (c, n) => `perp orders per 24 hours: ${countText(c.max_perp_orders_per_day)} → ${countText(n.max_perp_orders_per_day)}` },
];

/**
 * `base` with every part that `other` only tightens taken from `other`: `{ policy, parts }`, `parts` naming what was taken. For a repair
 * with two copies of the owner's limits and no way to tell which is the later one. A part that is tighter in one way and looser in
 * another (another address in the recipient list, another chain) stays as `base` has it: the result allows nothing `base` does not.
 */
export function stricterPolicy(base, other) {
  const [a, b] = [fold(base), fold(other)];
  const [tighter, wider] = [new Set(raisesBetween(b, a)), new Set(raisesBetween(a, b))];
  const taken = PARTS.filter((part) => part.raise.some((line) => tighter.has(line)) && !part.raise.some((line) => wider.has(line)));
  const policy = { ...a };
  for (const field of taken.flatMap((part) => part.fields)) {
    if (Object.hasOwn(b, field)) policy[field] = b[field];
    else delete policy[field];
  }
  return { policy, parts: taken.map((part) => part.key) };
}

const canon = (v) => JSON.stringify(v, (_k, x) => (Array.isArray(x) ? [...x].map((a) => (typeof a === "string" ? norm(a) : a)).sort() : x));
const iso = (ms) => new Date(ms).toISOString();

/** The policy file as verified, under the ledger lock: refused while anything is frozen (the owner repairs first). */
function verifiedStored() {
  const s = snapshot();
  if (s.problems.length) throw new Refused(s.problems);
  return { stored: s.policyText === null ? null : parsePolicyText(s.policyText), rows: s.rows, modulesChosen: Boolean(s.modules_chosen) };
}

/**
 * Set or change the owner's choices: any one of them, or several. What is not given stays as it was, and a limit never set
 * stays "no limit". Everything takes effect at once. Returns the policy in force and what (if anything) the change loosened:
 * `raises` holds the raisesBetween() lines, `changes` the same in the owner's words.
 */
export function setPolicy(opts, o = {}) {
  // One step under the ledger lock: the policy it starts from is the one it verified, and nothing changes underneath it.
  return withLedgerLock(() => setPolicyLocked(opts, o));
}

function setPolicyLocked(opts, { now = Date.now() } = {}) {
  const { perTx, perDay, allowRecipients, chains, checkGate, approval, onCheckUnavailable, swapSlippageBps, maxTradesPerDay, maxGasUsdPerTx, swaps, purchases, tradeWarnings, bridges, perps, perpMarkets, perpMaxOrder, perpMaxDay, perpMaxLeverage, perpMaxOrdersPerDay, modules, unitCaps, mcpActions } = opts;
  const { stored, rows, modulesChosen } = verifiedStored();
  // If policy.json is gone (removed, or never written after a crash) but the ledger recorded one, that is what the change is
  // made to and compared with: the owner's other choices are kept, and a raise still shows up as one.
  const recorded = stored ? null : lastRecordedPolicy(rows);
  const base = stored ?? recorded;
  const prev = base ? fold(base) : null;
  const nextModules = parseModules(modules);
  // What the change is measured against. No policy = no limits, and purchases and flagged trades asking.
  // When the owner's choice of modules was lost (the seal says one was made), a new one is measured from "research" alone.
  const cmp = { ...(prev ?? {}), ...(modulesChosen && !speaksOfModules(base) && nextModules !== undefined ? { modules: ["research"] } : {}) };
  const pick = (v, key, fallback = null) => (v === undefined ? (prev?.[key] ?? fallback) : v);
  const next = {
    schema: POLICY_SCHEMA,
    set_at: iso(now),
    max_usd_per_tx: perTx === undefined ? (prev?.max_usd_per_tx ?? null) : parseLimit(perTx, "--per-tx"),
    // Rolling 24 hours, not a calendar day.
    max_usd_per_day: perDay === undefined ? (prev?.max_usd_per_day ?? null) : parseLimit(perDay, "--per-day"),
    // null = any recipient; a list = only these (lower-cased EVM, exact Solana).
    allow_recipients: allowRecipients === undefined ? (prev?.allow_recipients ?? null) : parseAllowlist(allowRecipients),
    // null = every chain the kit supports; a list = only these.
    chains: pick(parseChains(chains), "chains"),
    check_gate: pick(parseChoice(checkGate, CHECK_GATES, "--check-gate"), "check_gate"),
    approval: pick(parseChoice(approval, APPROVAL_MODES, "--approval"), "approval"),
    on_check_unavailable: pick(parseChoice(onCheckUnavailable, UNAVAILABLE_MODES, "--on-check-unavailable"), "on_check_unavailable"),
    // null = never chosen, which asks (purchasesAsk).
    purchase_approval: pick(parseChoice(purchases, PURCHASE_MODES, "--purchases"), "purchase_approval"),
  };
  // Written only once the owner chose: absent asks (tradeWarningsAsk).
  const warnings = parseChoice(tradeWarnings, TRADE_WARNING_MODES, "--trade-warnings") ?? prev?.trade_warnings;
  if (warnings !== undefined) next.trade_warnings = warnings;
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
  // Unchanged by a change to something else: swaps the owner turned off stay off until `--swaps on`.
  next.swaps_off = swapsChoice === "off" || bps === "off" ? true : swapsChoice === "on" ? false : !swapsEnabled(prev);
  // Bridges: the same.
  const bridgesChoice = parseChoice(bridges, ["on", "off"], "--bridges");
  next.bridges_off = bridgesChoice === "off" ? true : bridgesChoice === "on" ? false : !bridgesEnabled(prev);
  // "off" turns swaps off and keeps the cap, which a perps order also follows. "none" removes it.
  const nextBps = bps !== undefined && bps !== "off" ? bps : prev?.max_slippage_bps;
  const nextTrades = trades !== undefined ? trades : prev?.max_trades_per_day;
  if (Number.isInteger(nextBps)) next.max_slippage_bps = nextBps;
  if (Number.isInteger(nextTrades)) next.max_trades_per_day = nextTrades;
  // The optional network fee cap: written only while one is set, on every EVM chain.
  const gasCap = maxGasUsdPerTx === undefined ? prev?.max_gas_usd_per_tx : parseLimit(maxGasUsdPerTx, "--max-gas-usd-per-tx");
  if (typeof gasCap === "number") next.max_gas_usd_per_tx = gasCap;
  // Perps (Hyperliquid): on unless the owner turns them off. Every limit is optional, and absent or null is no limit. A part is written
  // only once the owner mentions it, and `perps_off` only once perps were, so a policy that never touched perps is unchanged.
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
  // Action tools on the kit's own MCP server (`mcp actions on|off`): on unless the owner turns them off; written only once mentioned.
  const mcpChoice = parseChoice(mcpActions, ["on", "off"], "mcp actions");
  if (mcpChoice !== undefined || (prev && Object.hasOwn(prev, "mcp_actions"))) next.mcp_actions = mcpChoice === undefined ? mcpActionsOn(prev) : mcpChoice === "on";
  // "If a check can't run" only means something while a check can stop a spend. With the gate
  // off it is cleared, so status never shows a choice that does nothing (live test, 2026-10-09),
  // and turning the gate back on asks for it again (no default).
  if (!["no", "caution"].includes(next.check_gate)) next.on_check_unavailable = null;
  if (["no", "caution"].includes(next.check_gate) && !next.on_check_unavailable) {
    throw new Error(`with --check-gate on, also choose --on-check-unavailable allow|refuse: what to do when the check can't run (no default). Add it to the same command, for example: sato-agent policy set --check-gate ${next.check_gate} --on-check-unavailable refuse (or --on-check-unavailable allow).`);
  }
  const raises = raisesBetween(cmp, next);
  // Each raise in the owner's words, one line a part. "purchases: ask -> auto" with no change to the purchase choice itself is the
  // approval part's doing, and so it is for trade warnings.
  const loosened = new Set();
  const byApproval = { purchases: "purchase_approval", trade_warnings: "trade_warnings" };
  for (const r of raises) {
    const part = PARTS.find((x) => x.raise.includes(r));
    const own = byApproval[part?.key];
    if (part) loosened.add(own && (next[own] ?? null) === (cmp[own] ?? null) ? "approval" : part.key);
  }
  const changes = PARTS.filter((x) => loosened.has(x.key)).map((x) => x.text(cmp, next));
  if (!stored && recorded) raises.unshift("policy file was missing; compared with the last recorded policy");
  commitPolicy(policyFileText(next), {
    id: randomUUID(),
    ts: iso(now),
    kind: "policy",
    status: raises.length ? "raised" : "changed",
    raises,
    from: base,
    to: next,
  });
  return { policy: next, raised: raises.length > 0, raises, changes, first: !prev };
}

/** The chains this policy allows: the owner's list, or every chain the kit supports when they chose none. */
export const allowedChains = (policy) => (policy && Array.isArray(policy.chains) ? policy.chains : CHAINS);

const chainNotAllowed = (chains, observed) => ({
  rule: "chain_not_allowed",
  limit: chains,
  observed,
  message: `the owner set this agent to work on ${chains.join(" and ")} only; to add ${observed}: \`sato-agent policy set --chains ${[...chains, observed].sort().join(",")}\`. To remove this limit: \`sato-agent policy set --chains all\`. Only the owner decides whether it changes`,
});

/**
 * Which EVM chain a command is about: `requested` (`--chain`) if given, else the owner's one EVM chain that has `feature` (a registry
 * feature: "register", "swap", ...; none = any EVM chain). A bot the owner set to work on two EVM chains must say which; one that
 * works on no EVM chain, or whose owner chose no chains, gets the default (Base), as in v0.3.
 * Throws a plain Error (a usage problem) or Refused (the owner's choices, or the chain, rule it out).
 */
export function evmChainFor(requested, feature, policy = loadPolicy()) {
  const has = (k) => isEvm(k) && (feature === undefined || hasFeature(k, feature));
  const chains = policy && Array.isArray(policy.chains) ? policy.chains : null;
  const wanted = requested === undefined || requested === null ? undefined : String(requested).toLowerCase();
  if (wanted !== undefined) {
    if (!isEvm(wanted)) throw new Error(`--chain must be ${orList(evmChainKeys())} here`);
    if (!has(wanted)) throw new Refused([{ rule: "chain_no_feature", limit: chainsWith(feature), observed: wanted, message: `${reasonFor(wanted, capabilityOfFeature(feature))}; ${feature} works on ${labelList(chainsWith(feature).filter(isEvm))}` }]);
    if (chains && !chains.includes(wanted)) throw new Refused([chainNotAllowed(chains, wanted)]);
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
 * When enough of the last 24 hours rolls off for one more spend to fit, as an ISO time, or null when that is not known (it is over the
 * whole limit by itself, or what fills the limit has no known outcome yet and counts until it does). `rows`: [{ at, amount }], the
 * counted spends of the last 24 hours, oldest first; `over`: how much must roll off.
 */
function roomAt(rows, over) {
  let gone = 0;
  for (const r of rows ?? []) {
    gone += r.amount;
    if (gone >= over) return iso(r.at + DAY_MS);
  }
  return null;
}
const DAY_MS = 24 * 60 * 60 * 1000;
const roomText = (at) => (at ? `. Room frees up at ${at}` : "");

/**
 * Check one spend against the limits the owner set. Returns the refusals (empty = allowed). No policy, or a limit never set, refuses
 * nothing. Each refusal names the rule, the limit, what was observed and the command that changes it.
 */
export function evaluate(policy, spend, spent) {
  const { to, chain, kind, slippage_bps } = spend;
  // A token with no price (a send of an ordinary token) counts $0: the limits cannot measure it, and it is never refused for lacking a price.
  // The chain's pinned wrapped BTC is NOT such a token: its sends carry a real USD figure from the BTC/USD feed (src/chains.js `wrappedBtc`).
  const usd = spend.unpriced === true ? 0 : spend.usd;
  const s = typeof spent === "number" ? { usd: spent, unreadable: [] } : spent;
  // An unreadable ledger line, or a ledger, policy or wallet that does not match its seal, stops everything before any other
  // rule (a deleted policy.json is "tampered", not "no limits").
  const stops = [
    ...(s.unreadable.length ? [{ rule: "ledger_unreadable", limit: null, observed: s.unreadable, message: `the spend ledger has unreadable line(s) ${s.unreadable.join(", ")}; spending is stopped until the owner looks at ${paths.ledger()}` }] : []),
    ...(s.frozen ?? []),
  ];
  if (stops.length) return stops;
  // A field of a shape the kit never writes (a limit as text, a list that is not a list) is refused, never read as "no limit".
  const malformed = policy ? policyShapeProblems(policy) : [];
  if (malformed.length) return [{ rule: "policy_invalid", limit: null, observed: malformed, message: `the limits file has fields the kit never writes (${malformed.join(", ")}); nothing is spent until the owner asks for \`sato-agent repair\`` }];
  policy = normalizePolicy(policy ?? {});
  const out = [];
  if (chain && Array.isArray(policy.chains) && !policy.chains.includes(chain)) out.push(chainNotAllowed(policy.chains, chain));
  if (!(usd > 0) && spend.unpriced !== true) out.push({ rule: "amount", limit: ">0", observed: usd, message: "amount must be positive" });
  if (policy.max_usd_per_tx !== null && usd > policy.max_usd_per_tx) {
    out.push({ rule: "max_usd_per_tx", limit: policy.max_usd_per_tx, observed: usd, message: `$${round(usd)} is over the owner's limit of $${policy.max_usd_per_tx} per transaction. ${limitHelp("max_usd_per_tx")}` });
  }
  // Compared in whole micro-dollars, so a spend that exactly reaches the limit is allowed.
  // The limit is rounded DOWN (a hand-edited policy with more decimals can only get stricter).
  const dayMicro = policy.max_usd_per_day === null ? Infinity : Math.floor(policy.max_usd_per_day * 1e6 + 1e-7);
  if (micro(s.usd) + micro(usd) > dayMicro) {
    const at = roomAt(s.recent, micro(s.usd) + micro(usd) - dayMicro);
    out.push({
      rule: "max_usd_per_day",
      limit: policy.max_usd_per_day,
      observed: round(s.usd + usd),
      ...(at ? { room_at: at } : {}),
      message: `would bring the last 24 hours to $${round(s.usd + usd)}, over the owner's limit of $${policy.max_usd_per_day} ($${round(s.usd)} already spent)${s.older_unfinished_usd > 0 ? `; $${round(Math.min(s.older_unfinished_usd, s.usd))} of that is from spends more than 24 hours old whose outcome is not known, which count until resolved (\`sato-agent reconcile\`, or see \`sato-agent holds\`)` : ""}${roomText(at)}. ${limitHelp("max_usd_per_day")}`,
    });
  }
  // A swap pays a pinned router and the output comes back to the agent itself, and a bridge pays a pinned contract and the funds go to
  // the agent's own address on its other chain, so the payee allowlist does not apply to either; their own caps below do.
  if (kind !== "swap" && kind !== "bridge" && Array.isArray(policy.allow_recipients) && to && !policy.allow_recipients.map(norm).includes(norm(to))) {
    out.push({ rule: "allow_recipients", limit: policy.allow_recipients, observed: to, message: `recipient ${to} is not on the owner's list of addresses this agent may pay (${policy.allow_recipients.length} on it). ${limitHelp("allow_recipients")}` });
  }
  if (kind === "swap") {
    if (!swapsEnabled(policy)) {
      out.push({ rule: "swaps_not_enabled", limit: null, observed: null, message: "the owner turned swaps off; they turn them back on with `sato-agent policy set --swaps on`" });
    } else {
      if (slippage_bps !== undefined && Number.isInteger(policy.max_slippage_bps) && slippage_bps > policy.max_slippage_bps) {
        out.push({ rule: "max_slippage_bps", limit: policy.max_slippage_bps, observed: slippage_bps, message: `slippage of ${slippage_bps} bps is over the owner's cap of ${policy.max_slippage_bps} bps. ${limitHelp("max_slippage_bps")}` });
      }
      if (Number.isInteger(policy.max_trades_per_day) && (s.swaps ?? 0) + 1 > policy.max_trades_per_day) {
        const at = roomAt(s.recent_swaps, (s.swaps ?? 0) + 1 - policy.max_trades_per_day);
        out.push({ rule: "max_trades_per_day", limit: policy.max_trades_per_day, observed: (s.swaps ?? 0) + 1, ...(at ? { room_at: at } : {}), message: `would be swap number ${(s.swaps ?? 0) + 1} in the last 24 hours; the owner's cap is ${policy.max_trades_per_day}${s.older_unfinished_swaps > 0 ? `. Swaps in that count that are older than 24 hours, with an unknown outcome: ${s.older_unfinished_swaps}. They count until resolved (\`sato-agent holds\`)` : ""}${roomText(at)}. ${limitHelp("max_trades_per_day")}` });
      }
    }
  }
  if (kind === "bridge" && !bridgesEnabled(policy)) {
    out.push({ rule: "bridges_not_enabled", limit: null, observed: null, message: "the owner turned bridges off; they turn them back on with `sato-agent policy set --bridges on`" });
  }
  return out;
}

const round = (n) => Math.round(n * 1e6) / 1e6;
const micro = (n) => Math.round(n * 1e6);
