// Hyperliquid action signing for the kit. The user's key signs here, on the user's
// machine; nothing is sent from this file (src/perps/hl.js sends).
//
// A CLOSED LIST per key. The trading key (an approved Hyperliquid "agent" key) signs
// only order, cancel, cancelByCloid, updateLeverage (isolated) and scheduleCancel. The
// main key signs only approveBuilderFee (exactly Sato Hub's rate, or 0% to revoke),
// approveAgent, and, so the owner can still close after `perps revoke` (owner ruling
// 2026-12-09), order when EVERY order in it is a close (reduce-only, immediate-or-cancel)
// and cancel. The main key never signs an opening order, and no key signs a withdrawal
// (no command uses one). Every other action type (vaultTransfer, usdSend, spotSend,
// sendAsset, withdraw3, twapOrder, ...) is refused before anything is signed:
// hl_action_not_allowed.
//
// The builder field: an order carries Sato Hub's builder (the pinned address at exactly
// the kit's fee) or, only when every order in it is a close, no builder field at all
// (after a revoke the wallet approves 0%, and Hyperliquid refuses an order whose fee is
// above the approval). An opening order without the builder field is never signed, on
// either key: builder_not_pinned.
//
// Each action is rebuilt from its known fields in the SDK's key order, so an extra
// field is refused rather than signed. Two signing schemes (Hyperliquid docs,
// "Signing"): L1 actions sign keccak(msgpack(action) ‖ nonce ‖ vault flag ‖
// expiresAfter) as an EIP-712 "Agent" with chainId 1337; user-signed actions sign
// their fields as EIP-712 under "HyperliquidSignTransaction". Both are checked byte
// for byte against the official Python SDK (test/fixtures/hl-vectors.json).

import { keccak256, concatHex, toHex, isAddress, getAddress } from "viem";
import { Refused } from "../errors.js";
import { isStandInApproval, signAccountTyped } from "../signers/sign.js";
import { packb } from "./msgpack.js";
import { HL_BUILDER_MAX_FEE_RATE, HL_BUILDER_TENTHS_BPS, HL_MAINNET_ENABLED, tenthsBpsToPercent } from "./terms.js";

// Kept in src/perps/terms.js, which `help` can read without loading this file: the mainnet switch and the builder fee.
export { HL_BUILDER_MAX_FEE_RATE, HL_BUILDER_TENTHS_BPS, HL_MAINNET_ENABLED, tenthsBpsToPercent };

/** Sato Hub's builder address (the same pinned recipient as src/swap/evm.js SATO_FEE_RECIPIENT; a test keeps them equal). */
export const HL_BUILDER_ADDRESS = "0xcEE53Eb001d4d1743EF9df333Dcf45bC38622bE9";

/** Hyperliquid's percent string → tenths of a basis point, or null when it is not a plain, exact percent ("0.05%" → 50). */
export function percentToTenthsBps(rate) {
  const m = typeof rate === "string" ? /^(0|[1-9][0-9]{0,2})(?:\.([0-9]{1,3}))?%$/.exec(rate) : null;
  if (!m) return null;
  return Number(m[1]) * 1000 + Number((m[2] ?? "").padEnd(3, "0"));
}

export const HL_BUILDER_REVOKE_RATE = "0%";
/** An order's expiresAfter may be at most this far past its nonce. */
export const HL_MAX_EXPIRES_MS = 60_000;
/** signatureChainId for user-signed actions (the SDK's; any chain is accepted by the venue). */
export const HL_SIGNATURE_CHAIN_ID = "0x66eee";
/** The longest a trading (agent) key may be approved for: Hyperliquid's own maximum, 180 days. */
export const HL_AGENT_MAX_VALID_MS = 180 * 24 * 3600 * 1000;
const AGENT_NAME = /^([\x20-\x7e]{0,40}) valid_until (\d{13})$/;

export const TRADING_ACTIONS = Object.freeze(["order", "cancel", "cancelByCloid", "updateLeverage", "scheduleCancel"]);
/**
 * The main key's list. Its `order` is closes only (every order reduce-only + Ioc), checked in the order builder. No withdrawal:
 * no command of the kit withdraws, so withdraw3 is not on any list (the owner withdraws on Hyperliquid's own app).
 */
export const MAIN_ACTIONS = Object.freeze(["approveBuilderFee", "approveAgent", "order", "cancel"]);
/** Named here so a reader sees them; the closed list refuses these and every other type alike. */
export const NEVER_SIGNED = Object.freeze(["vaultTransfer", "usdSend", "spotSend", "sendAsset", "withdraw3", "twapOrder", "usdClassTransfer", "subAccountTransfer", "tokenDelegate", "convertToMultiSigUser"]);

const ZERO = "0x0000000000000000000000000000000000000000";

const refuse = (rule, message, limit = null, observed = null) => new Refused([{ rule, limit, observed, message }]);
const notAllowed = (message, observed = null) => refuse("hl_action_not_allowed", message, "the kit's closed list of Hyperliquid actions", observed);

// ---------- field checks ----------
const isPlainObject = (x) => x !== null && typeof x === "object" && Object.getPrototypeOf(x) === Object.prototype;
const DECIMAL = /^(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$/; // the SDK's float_to_wire form: no exponent, no trailing zeros, no sign
const CLOID = /^0x[0-9a-f]{32}$/;

function onlyKeys(obj, allowed, what) {
  if (!isPlainObject(obj)) throw notAllowed(`${what} is not an object`);
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) throw notAllowed(`${what} has a field the kit does not sign: ${k}`, k);
}
function uint(x, what, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isSafeInteger(x) || x < min || x > max) throw notAllowed(`${what} must be a whole number from ${min} to ${max}`, String(x));
  return x;
}
function bool(x, what) {
  if (typeof x !== "boolean") throw notAllowed(`${what} must be true or false`, String(x));
  return x;
}
function decimal(x, what, { positive = true } = {}) {
  if (typeof x !== "string" || x.length > 40 || !DECIMAL.test(x)) throw notAllowed(`${what} must be a plain decimal string (like "0.001")`, String(x));
  if (positive && !/[1-9]/.test(x)) throw notAllowed(`${what} must be above zero`, x);
  return x;
}
function address(x, what) {
  if (typeof x !== "string" || !isAddress(x, { strict: false })) throw notAllowed(`${what} is not an address`, String(x));
  return x;
}
const sameAddress = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();

// ---------- per-type canonical builders (key order = the SDK's) ----------
function orderWire(o, i) {
  onlyKeys(o, ["a", "b", "p", "s", "r", "t", "c"], `orders[${i}]`);
  onlyKeys(o.t, ["limit"], `orders[${i}].t (only limit orders)`);
  onlyKeys(o.t.limit, ["tif"], `orders[${i}].t.limit`);
  if (!["Gtc", "Ioc", "Alo"].includes(o.t.limit.tif)) throw notAllowed(`orders[${i}] tif must be Gtc, Ioc or Alo`, String(o.t.limit.tif));
  const w = {
    a: uint(o.a, `orders[${i}].a (asset)`),
    b: bool(o.b, `orders[${i}].b (is buy)`),
    p: decimal(o.p, `orders[${i}].p (price)`),
    s: decimal(o.s, `orders[${i}].s (size)`),
    r: bool(o.r, `orders[${i}].r (reduce only)`),
    t: { limit: { tif: o.t.limit.tif } },
  };
  if (o.c !== undefined && o.c !== null) {
    if (typeof o.c !== "string" || !CLOID.test(o.c)) throw notAllowed(`orders[${i}].c (client order id) must be 0x + 32 lowercase hex characters`, String(o.c));
    w.c = o.c;
  }
  return w;
}

/** A close: reduce-only and immediate-or-cancel (it can only shrink a position, and never rests on the book). */
const isClose = (w) => w.r === true && w.t.limit.tif === "Ioc";

const L1 = {
  order(a, { role }) {
    onlyKeys(a, ["type", "orders", "grouping", "builder"], "order");
    if (!Array.isArray(a.orders) || a.orders.length < 1 || a.orders.length > 10) throw notAllowed("order needs 1 to 10 orders", String(a.orders?.length));
    if (a.grouping !== "na") throw notAllowed('order grouping must be "na"', String(a.grouping));
    const orders = a.orders.map(orderWire);
    const allClose = orders.every(isClose);
    // No builder field (the key absent, never null): only an order whose every part is a close.
    const noBuilder = a.builder === undefined;
    if (noBuilder) {
      if (!allClose) throw refuse("builder_not_pinned", "an order without Sato Hub's builder field is signed only when every order in it is a close (reduce-only, immediate-or-cancel)", HL_BUILDER_ADDRESS, "none");
    } else {
      if (!isPlainObject(a.builder)) throw refuse("builder_not_pinned", "the builder field is not Sato Hub's pinned builder", HL_BUILDER_ADDRESS, String(a.builder));
      onlyKeys(a.builder, ["b", "f"], "order.builder");
      if (!sameAddress(a.builder.b, HL_BUILDER_ADDRESS)) throw refuse("builder_not_pinned", "the builder address is not Sato Hub's pinned address", HL_BUILDER_ADDRESS, String(a.builder.b));
      if (a.builder.f !== HL_BUILDER_TENTHS_BPS) throw refuse("builder_fee_mismatch", "the builder fee is not the kit's pinned rate", String(HL_BUILDER_TENTHS_BPS), String(a.builder.f));
    }
    // The wallet's own key signs closes only: never an opening order, with or without the builder field.
    if (role === "main" && !allClose) throw notAllowed("the main key signs only closing orders (every order reduce-only and immediate-or-cancel); nothing was signed", "opening order");
    // Key order = the SDK's order_action: type, orders, grouping, then builder only when there is one.
    const w = { type: "order", orders, grouping: "na" };
    if (!noBuilder) w.builder = { b: HL_BUILDER_ADDRESS.toLowerCase(), f: HL_BUILDER_TENTHS_BPS };
    return w;
  },
  cancel(a) {
    onlyKeys(a, ["type", "cancels"], "cancel");
    if (!Array.isArray(a.cancels) || a.cancels.length < 1 || a.cancels.length > 50) throw notAllowed("cancel needs 1 to 50 cancels");
    return { type: "cancel", cancels: a.cancels.map((c, i) => (onlyKeys(c, ["a", "o"], `cancels[${i}]`), { a: uint(c.a, `cancels[${i}].a`), o: uint(c.o, `cancels[${i}].o`) })) };
  },
  cancelByCloid(a) {
    onlyKeys(a, ["type", "cancels"], "cancelByCloid");
    if (!Array.isArray(a.cancels) || a.cancels.length < 1 || a.cancels.length > 50) throw notAllowed("cancelByCloid needs 1 to 50 cancels");
    return {
      type: "cancelByCloid",
      cancels: a.cancels.map((c, i) => {
        onlyKeys(c, ["asset", "cloid"], `cancels[${i}]`);
        if (typeof c.cloid !== "string" || !CLOID.test(c.cloid)) throw notAllowed(`cancels[${i}].cloid must be 0x + 32 lowercase hex characters`, String(c.cloid));
        return { asset: uint(c.asset, `cancels[${i}].asset`), cloid: c.cloid };
      }),
    };
  },
  updateLeverage(a) {
    onlyKeys(a, ["type", "asset", "isCross", "leverage"], "updateLeverage");
    if (a.isCross !== false) throw notAllowed("leverage is set isolated only (isCross: false)", String(a.isCross));
    return { type: "updateLeverage", asset: uint(a.asset, "asset"), isCross: false, leverage: uint(a.leverage, "leverage", { min: 1, max: 100 }) };
  },
  scheduleCancel(a) {
    onlyKeys(a, ["type", "time"], "scheduleCancel");
    const w = { type: "scheduleCancel" };
    if (a.time !== undefined && a.time !== null) w.time = uint(a.time, "time", { min: 1 });
    return w;
  },
};

// User-signed actions: the EIP-712 fields (in order) and the field that carries the nonce.
const USER = {
  approveBuilderFee: {
    primaryType: "HyperliquidTransaction:ApproveBuilderFee",
    fields: [["hyperliquidChain", "string"], ["maxFeeRate", "string"], ["builder", "address"], ["nonce", "uint64"]],
    nonceField: "nonce",
    build(a) {
      onlyKeys(a, ["type", "maxFeeRate", "builder", "nonce"], "approveBuilderFee");
      if (!sameAddress(a.builder, HL_BUILDER_ADDRESS)) throw refuse("builder_not_pinned", "only Sato Hub's pinned builder address is ever approved", HL_BUILDER_ADDRESS, String(a.builder));
      if (a.maxFeeRate !== HL_BUILDER_MAX_FEE_RATE && a.maxFeeRate !== HL_BUILDER_REVOKE_RATE) {
        throw refuse("builder_fee_mismatch", `the kit approves exactly ${HL_BUILDER_MAX_FEE_RATE} (or ${HL_BUILDER_REVOKE_RATE} to revoke), never another cap`, HL_BUILDER_MAX_FEE_RATE, String(a.maxFeeRate));
      }
      return { maxFeeRate: a.maxFeeRate, builder: address(a.builder, "builder"), nonce: uint(a.nonce, "nonce", { min: 1 }), type: "approveBuilderFee" };
    },
  },
  approveAgent: {
    primaryType: "HyperliquidTransaction:ApproveAgent",
    fields: [["hyperliquidChain", "string"], ["agentAddress", "address"], ["agentName", "string"], ["nonce", "uint64"]],
    nonceField: "nonce",
    build(a, { signer, expectedAgent, now }) {
      onlyKeys(a, ["type", "agentAddress", "agentName", "nonce"], "approveAgent");
      address(a.agentAddress, "agentAddress");
      if (sameAddress(a.agentAddress, signer) || sameAddress(a.agentAddress, ZERO)) throw notAllowed("the trading key must be a new address, not the main key or zero", a.agentAddress);
      // Only the trading key the kit itself made (and sealed) is ever approved: the caller names it, and it must match.
      if (typeof expectedAgent !== "string" || !isAddress(expectedAgent, { strict: false }) || !sameAddress(a.agentAddress, expectedAgent)) {
        throw refuse("hl_agent_key_mismatch", "the agent address is not the trading key this kit made; nothing was signed", expectedAgent ?? "the kit's own trading key", a.agentAddress);
      }
      // Hyperliquid (exchange-endpoint docs, "Approve an API wallet"): "A custom expiration can be set by appending
      // `valid_until {timestamp}` after the name", and "The expiration can be at most 180 days in the future". The unit is
      // milliseconds: confirmed on testnet 2026-12-08, when an accepted approval of "sato valid_until 1799350381641" was stored
      // by the venue as name "sato", validUntil 1799350381641 (30 days out). So 13 digits are required here.
      const m = typeof a.agentName === "string" ? AGENT_NAME.exec(a.agentName) : null;
      if (!m) throw refuse("hl_agent_expiry_invalid", 'agentName must be "<name> valid_until <13-digit ms timestamp>": a trading key is never approved without an expiry', "<name> valid_until <ms>", String(a.agentName));
      // A second "valid_until" inside the name could be the one the venue reads: the name before the expiry may not carry one.
      if (/valid_until/i.test(m[1])) throw refuse("hl_agent_expiry_invalid", "the name before valid_until may not itself contain valid_until; nothing was signed", "<name> valid_until <ms>", String(a.agentName));
      const until = Number(m[2]);
      if (!(until > now) || until > now + HL_AGENT_MAX_VALID_MS) {
        throw refuse("hl_agent_expiry_invalid", "valid_until must be in the future and at most 180 days ahead", `now < valid_until <= now + ${HL_AGENT_MAX_VALID_MS} ms`, String(until));
      }
      return { type: "approveAgent", agentAddress: a.agentAddress, agentName: a.agentName, nonce: uint(a.nonce, "nonce", { min: 1 }) };
    },
    // An unnamed agent is signed with agentName "" and sent without the field (the SDK's behaviour).
    post: (w) => (w.agentName === "" ? (({ agentName, ...rest }) => rest)(w) : w),
  },
};

// ---------- hashing (exported for the vector tests) ----------
/** keccak256(msgpack(action) ‖ nonce(8 BE) ‖ vault flag[‖ vault] [‖ 0x00 ‖ expiresAfter(8 BE)]), as the SDK's action_hash. */
export function actionHash(action, nonce, { vaultAddress = null, expiresAfter = null } = {}) {
  const parts = [toHex(packb(action)), toHex(BigInt(nonce), { size: 8 })];
  if (vaultAddress === null) parts.push("0x00");
  else parts.push("0x01", vaultAddress.toLowerCase());
  if (expiresAfter !== null && expiresAfter !== undefined) parts.push("0x00", toHex(BigInt(expiresAfter), { size: 8 }));
  return keccak256(concatHex(parts));
}

const DOMAIN_TYPE = [
  { name: "name", type: "string" },
  { name: "version", type: "string" },
  { name: "chainId", type: "uint256" },
  { name: "verifyingContract", type: "address" },
];

/** The EIP-712 payload an L1 action signs (the SDK's l1_payload). */
export function l1TypedData(hash, isMainnet) {
  return {
    domain: { chainId: 1337, name: "Exchange", verifyingContract: ZERO, version: "1" },
    types: { EIP712Domain: DOMAIN_TYPE, Agent: [{ name: "source", type: "string" }, { name: "connectionId", type: "bytes32" }] },
    primaryType: "Agent",
    message: { source: isMainnet ? "a" : "b", connectionId: hash },
  };
}

/** The EIP-712 payload a user-signed action signs (the SDK's user_signed_payload). */
export function userTypedData(type, signedAction) {
  const spec = USER[type];
  return {
    domain: { name: "HyperliquidSignTransaction", version: "1", chainId: Number.parseInt(signedAction.signatureChainId, 16), verifyingContract: ZERO },
    types: { EIP712Domain: DOMAIN_TYPE, [spec.primaryType]: spec.fields.map(([name, t]) => ({ name, type: t })) },
    primaryType: spec.primaryType,
    message: Object.fromEntries(spec.fields.map(([name]) => [name, signedAction[name]])),
  };
}

/** A 65-byte signature as the SDK writes it: r and s as minimal hex (eth_utils.to_hex of an int), v 27/28. */
export function splitSignature(sig) {
  const hex = sig.slice(2);
  const strip = (h) => "0x" + (BigInt("0x" + h).toString(16));
  let v = Number.parseInt(hex.slice(128, 130), 16);
  if (v < 27) v += 27;
  return { r: strip(hex.slice(0, 64)), s: strip(hex.slice(64, 128)), v };
}

// ---------- the one entry point ----------
const venue = (isMainnet) => (isMainnet ? "Mainnet" : "Testnet");

/** What the signer is told an approval is for: the trading key the caller made, or Sato Hub's pinned builder at the kit's rate. */
const approval = (type, wire, expectedAgent, network) =>
  type === "approveAgent"
    ? { purpose: "hyperliquid_agent_approval", expect: { network, recipient: expectedAgent } }
    : { purpose: "hyperliquid_builder_fee_approval", expect: { network, recipient: HL_BUILDER_ADDRESS, maxFeeRate: wire.maxFeeRate === HL_BUILDER_REVOKE_RATE ? HL_BUILDER_REVOKE_RATE : HL_BUILDER_MAX_FEE_RATE } };

/**
 * What is still signed and sent while the kit is stopped (src/stop.js): what a pause or a freeze lets through too, so an owner can
 * always get out. Closing orders, cancels, and what `perps revoke` sends (the 0% fee, and `standIn`: the key that is erased at once;
 * src/signers/purposes.js also reads that from the approval itself, so `standIn` alone never lets an ordinary approval through).
 */
export const goesOnWhileStopped = (action, { standIn = false } = {}) =>
  (action?.type === "order" && Array.isArray(action.orders) && action.orders.length > 0 && action.orders.every((o) => o?.r === true && o?.t?.limit?.tif === "Ioc")) ||
  action?.type === "cancel" ||
  (action?.type === "approveBuilderFee" && action.maxFeeRate === HL_BUILDER_REVOKE_RATE) ||
  (action?.type === "approveAgent" && standIn === true && isStandInApproval(action));

/**
 * Check an action against the closed list for `role`, rebuild it canonically and sign it.
 * Returns the /exchange body: { action, nonce, signature[, expiresAfter] } (never a vaultAddress).
 *
 *  role: "trading" (the approved agent key) or "main" (the wallet's own key)
 *  network: "testnet" or "mainnet" (mainnet is refused only in a build with HL_MAINNET_ENABLED false)
 *  account: who signs, { address, signer } (src/signers/hyperliquid-agent.js) or a viem local account ({ address, signTypedData })
 *  nonce: L1 actions only (user-signed actions carry their own nonce/time field)
 *  expectedAgent: approveAgent only, the address of the trading key the kit made; any other agentAddress is refused
 *  standIn: `perps revoke` only, the approveAgent for the key it erases at once (it goes on while the kit is stopped)
 *  now: the clock for valid_until checks (tests)
 *  requestId: an order's job id (src/jobs.js requestIdFor), so an outside signer can tell a repeat from a new request
 */
export async function signAction({ account, role, network, action, nonce, expiresAfter = null, expectedAgent = null, standIn = false, now = Date.now(), requestId }) {
  if (network !== "testnet" && network !== "mainnet") throw refuse("hl_network_unknown", 'network must be "testnet" or "mainnet"', "testnet|mainnet", String(network));
  if (network === "mainnet" && !HL_MAINNET_ENABLED) throw refuse("hl_mainnet_disabled", "Hyperliquid mainnet is switched off in this kit build; nothing was signed", "testnet only", "mainnet");
  if (role !== "trading" && role !== "main") throw refuse("hl_role_unknown", 'role must be "trading" or "main"', "trading|main", String(role));
  // The clock the expiry checks use: a whole, positive number of milliseconds (a test passes its own; anything else is refused).
  if (!Number.isSafeInteger(now) || now <= 0) throw refuse("hl_clock_invalid", "the clock (now) must be a whole, positive number of milliseconds; nothing was signed", "ms since 1970", String(now));
  if (!account || typeof (account.signer ?? account).signTypedData !== "function" || !isAddress(account.address ?? "")) throw notAllowed("no signing key");
  const type = isPlainObject(action) ? action.type : undefined;
  const allowed = role === "trading" ? TRADING_ACTIONS : MAIN_ACTIONS;
  if (typeof type !== "string" || !allowed.includes(type)) {
    const other = role === "trading" ? MAIN_ACTIONS : TRADING_ACTIONS;
    const why = typeof type === "string" && other.includes(type) ? `the ${role} key never signs ${type}` : `${String(type)} is not on the kit's list of Hyperliquid actions`;
    throw notAllowed(`${why}; nothing was signed`, String(type));
  }
  const isMainnet = network === "mainnet";
  const signer = getAddress(account.address);

  if (L1[type]) {
    const wire = L1[type](action, { role });
    uint(nonce, "nonce", { min: 1 });
    if (expiresAfter !== null && expiresAfter !== undefined) {
      if (!Number.isSafeInteger(expiresAfter) || expiresAfter <= nonce || expiresAfter > nonce + HL_MAX_EXPIRES_MS) {
        throw refuse("hl_expires_after_invalid", `expiresAfter must be after the nonce and at most ${HL_MAX_EXPIRES_MS / 1000} s past it`, `nonce + ${HL_MAX_EXPIRES_MS}`, String(expiresAfter));
      }
    }
    const hash = actionHash(wire, nonce, { expiresAfter });
    // The signer is told the hash of the action above and the network; which order it is was judged by the closed list here.
    // The signer looks for the owner's stop right before it signs, unless this is one of the exits (a close or a cancel).
    const ask = { purpose: "hyperliquid_action", expect: { network: venue(isMainnet), connectionId: hash }, ...(goesOnWhileStopped(wire) ? { exempt: "hyperliquid_exit" } : {}), requestId };
    const sig = await signAccountTyped({ signer: account.signer, account }, l1TypedData(hash, isMainnet), ask);
    const body = { action: wire, nonce, signature: splitSignature(sig) };
    if (expiresAfter !== null && expiresAfter !== undefined) body.expiresAfter = expiresAfter;
    return body;
  }

  const spec = USER[type];
  if (nonce !== undefined && nonce !== null) throw notAllowed(`${type} carries its own ${spec.nonceField}; pass no separate nonce`);
  if (expiresAfter !== null && expiresAfter !== undefined) throw notAllowed(`${type} is a user-signed action and takes no expiresAfter`);
  const wire = spec.build(action, { signer, expectedAgent, now });
  const signed = { ...wire, signatureChainId: HL_SIGNATURE_CHAIN_ID, hyperliquidChain: venue(isMainnet) };
  const ask = { ...approval(type, wire, expectedAgent, venue(isMainnet)), ...(goesOnWhileStopped(wire, { standIn }) ? { exempt: "hyperliquid_revoke" } : {}) };
  const sig = await signAccountTyped({ signer: account.signer, account }, userTypedData(type, signed), ask);
  return { action: spec.post ? spec.post(signed) : signed, nonce: signed[spec.nonceField], signature: splitSignature(sig) };
}
