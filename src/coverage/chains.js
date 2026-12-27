// What this kit does on each chain: one matrix, read by the `chains` command, by the commands' refusals and by docs/chains.md.
//
// "Supported" is computed from the chain table (src/chains.js features and pins), so the matrix cannot say yes where the code says no.
// Only the REASONS are written here. Facts only: this file reads no policy, wallet, ledger or network.

import { chainKeys, dlnSourceOf, debridgeChainIdOf, getChain, hasFeature, isEvm, isKnownChain, labelList, labelOf } from "../chains.js";
import { BRIDGE_SOURCES } from "../facts.js";

/** The capabilities, in the order they are printed. */
export const CAPABILITIES = Object.freeze(["balances", "send", "fund", "overview", "report", "practice", "swap", "x402", "bridge_from", "bridge_to", "payment_links", "giftcards", "amazon", "erc8004", "perps_funding", "price_preview"]);

/** The chain the Hub prices previews on (src/price-preview.js PREVIEW_CHAIN; test/chain-coverage.test.js holds the two equal). */
const PREVIEW_ON = "base";
const ALWAYS = Object.freeze(["balances", "fund", "overview", "report", "practice"]);
/** A capability -> the chain table's feature flag. */
const FEATURE = Object.freeze({ send: "send", swap: "swap", x402: "x402", payment_links: "checkout", giftcards: "giftcards", amazon: "amazon", erc8004: "register" });

/** Why, where the general sentence would say less than is known. */
const WHY = Object.freeze({
  x402: { bnb: "BNB Chain's stablecoins do not have the signed-authorization transfer (EIP-3009) that the x402 `exact` payment this kit makes uses" },
  bridge_from: {
    bnb: "deBridge sends BNB Chain orders through a contract this kit does not read yet, so it cannot check them",
    solana: "this kit cannot read deBridge's Solana transactions yet",
  },
});

const GENERAL = Object.freeze({
  send: "sending",
  swap: "swapping",
  x402: "paying x402 requests",
  bridge_from: "bridging from",
  bridge_to: "bridging to",
  payment_links: "paying payment links",
  giftcards: "buying gift cards",
  amazon: "Amazon orders",
  erc8004: "ERC-8004 agent registration",
});

function supported(key, capability) {
  if (ALWAYS.includes(capability)) return true;
  if (capability === "bridge_from") return BRIDGE_SOURCES.includes(key) && (dlnSourceOf(key) !== null);
  if (capability === "bridge_to") return debridgeChainIdOf(key) !== undefined;
  if (capability === "price_preview") return key === PREVIEW_ON;
  if (capability === "perps_funding") return false;
  return hasFeature(key, FEATURE[capability]);
}

function reason(key, capability) {
  if (capability === "perps_funding") return "the kit does not move money to a perps venue; you deposit there yourself";
  if (capability === "price_preview") return `price previews are not supported on ${labelOf(key)} yet, only on ${labelOf(PREVIEW_ON)}.`;
  if (capability === "erc8004" && !isEvm(key)) return "ERC-8004 is an EVM registry";
  const on = capability.startsWith("bridge_") ? "" : " on";
  return WHY[capability]?.[key] ?? `this version does not support ${GENERAL[capability]}${on} ${labelOf(key)}`;
}

/** `{ supported: true }` or `{ supported: false, reason }` for one capability of one chain. Throws on a chain or capability the kit does not know. */
export function capabilityOf(key, capability) {
  if (!isKnownChain(key)) throw new Error(`unknown chain: ${String(key).slice(0, 40)}`);
  if (!CAPABILITIES.includes(capability)) throw new Error(`unknown capability: ${String(capability).slice(0, 40)}`);
  return supported(key, capability) ? { supported: true } : { supported: false, reason: reason(key, capability) };
}

/** Why `capability` is off on `key`, or null when it is on. */
export const reasonFor = (key, capability) => capabilityOf(key, capability).reason ?? null;

/** The capability a chain-table feature flag stands for ("register" -> "erc8004"), or null. */
export const capabilityOfFeature = (feature) => Object.keys(FEATURE).find((c) => FEATURE[c] === feature) ?? null;

/** The whole matrix, chain table order. */
export const chainMatrix = () =>
  chainKeys().map((key) => {
    const c = getChain(key);
    return {
      chain: key,
      label: c.label,
      chain_id: c.chainId ?? null,
      native: c.native.symbol,
      stables: Object.keys(c.stables),
      capabilities: Object.fromEntries(CAPABILITIES.map((cap) => [cap, capabilityOf(key, cap)])),
    };
  });

/** The `chains` command's lines: what each chain does, then why each other capability is off. */
export function chainLines(matrix = chainMatrix()) {
  const lines = [];
  for (const m of matrix) {
    const yes = CAPABILITIES.filter((c) => m.capabilities[c].supported);
    const no = CAPABILITIES.filter((c) => !m.capabilities[c].supported);
    lines.push(`${m.label} (${m.chain}): ${m.native}, ${m.stables.join(" and ")}`);
    lines.push(`  yes: ${yes.join(", ")}`);
    for (const c of no) lines.push(`  no ${c}: ${m.capabilities[c].reason}`);
    // A token that cannot be the sold side of a swap (src/swap/run.js refuses it).
    const held = m.capabilities.swap.supported ? Object.values(getChain(m.chain).stables).filter((s) => s.approveZeroFirst) : [];
    for (const s of held) lines.push(`  note: swapping from ${s.symbol} on ${m.label} is not supported yet; swapping into ${s.symbol} and sending it are`);
    lines.push("");
  }
  lines.push(`A chain is used only if your limits name it: sato-agent policy set --chains (${labelList(chainKeys())}; adding one is your choice).`);
  return lines;
}
