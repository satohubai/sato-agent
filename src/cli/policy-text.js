// The owner's limits, in words.

import { OWNER_LIMITS, bridgesEnabled, fold, mcpActionsOn, perpsOn, policyShapeProblems, purchasesAsk, swapsEnabled, unitCapsText } from "../policy.js";
import { KIT_MODULES, modulesOf } from "../modules.js";
import { limitText } from "./io.js";
import { practiceFlag } from "../practice/suggest.js";

export const perpsLine = (p) => {
  // Every perps limit is optional: one that was never set is no limit.
  const usd = (v) => ((v ?? null) === null ? "no limit" : `$${v}`);
  const lev = Number.isInteger(p.max_perp_leverage) && p.max_perp_leverage >= 1 ? `up to ${p.max_perp_leverage}x` : "no limit but Hyperliquid's own";
  const markets = Array.isArray(p.perp_markets) ? p.perp_markets.join(", ") || "none" : "any";
  return `perps:           ${perpsOn(p) ? "on" : "off"} (Hyperliquid, \`perps status\`) · markets ${markets} · notional per order ${usd(p.max_perp_notional_per_order)} · opened per 24 hours ${usd(p.max_perp_notional_per_day)} · leverage ${lev} (isolated) · orders per 24 hours ${p.max_perp_orders_per_day ?? "no cap"}`;
};

// What is not a figure but also refuses what the agent asks for until the owner changes it.
const SWITCHES = [
  { field: "swaps_off", on: (v) => v === true, text: "swaps are off", remove: "sato-agent policy set --swaps on" },
  { field: "bridges_off", on: (v) => v === true, text: "bridges are off", remove: "sato-agent policy set --bridges on" },
  { field: "perps_off", on: (v) => v === true, text: "perps are off", remove: "sato-agent policy set --perps on" },
  { field: "check_gate", on: (v) => v === "no" || v === "caution", text: "a Sato Hub check can stop a spend", remove: "sato-agent policy set --check-gate off" },
];

/**
 * For a folder that had limits before this version: one line for each limit still in force, with the one command that removes it.
 * Empty when the owner set none. `policy` is a policy as it was read (null for none); nothing is read or written here.
 */
export function carriedLimitLines(policy) {
  const p = fold(policy);
  if (!p || typeof p !== "object") return [];
  // A field the kit cannot read refuses every spend with its own message, so it is not named as a limit here.
  const unreadable = policyShapeProblems(p);
  const set = OWNER_LIMITS.filter(({ field }) => (p[field] ?? null) !== null && !unreadable.includes(field))
    .filter(({ field }) => !(field === "unit_caps" && !p.unit_caps.length) && !(field === "modules" && modulesOf(p).length === KIT_MODULES.length))
    .map(({ field, say, remove }) => ({ text: say(p[field]), remove }));
  const off = SWITCHES.filter(({ field, on }) => on(p[field]));
  return [...set, ...off].map(({ text, remove }) => `${text}. To remove it: \`${remove}\``);
}

/** What happens to a trade the kit has a warning about (a wide price, a large price impact, a token with an issuer power). */
function warningsText(p) {
  if (p.trade_warnings === "auto") return `${p.approval === "ask" ? "every trade is asked anyway (approval is ask)" : "a flagged trade goes ahead"}; the warnings are shown and recorded`;
  return `ask the owner before a flagged trade${p.trade_warnings ? "" : " (the default)"}; \`policy set --trade-warnings auto${practiceFlag()}\` lets it go ahead, with the warnings shown and recorded`;
}

/** The first line of `status` and `policy show` when the owner set no limits. */
const noLimits = () => `limits:          none set. The agent can spend everything in its wallet; \`policy set${practiceFlag()}\` adds a limit whenever the owner wants one.`;

/** Instead of all the lines, when no limits file is there and the folder is frozen: the owner may have set some, so "none set" would be wrong. */
const limitsUnknown = () => `limits:          not readable. Spending is frozen until the owner asks for \`repair${practiceFlag()}\`, which puts back the last recorded limits if there are any.`;

export function policyText(policy, { frozen = false } = {}) {
  if (!policy && frozen) return limitsUnknown();
  const p = policy ?? {};
  return [
    ...(policy ? [] : [noLimits()]),
    `chains:          ${p.chains ? p.chains.join(", ") || "none" : "every chain"}`,
    ...(Object.hasOwn(p, "modules") ? [`modules:         ${modulesOf(p).join(", ")} (what belongs to another module is refused; \`help\` lists it)`] : []),
    `per transaction: ${limitText(p.max_usd_per_tx ?? null)}`,
    `per 24 hours:    ${limitText(p.max_usd_per_day ?? null)}`,
    `recipients:      ${p.allow_recipients ? p.allow_recipients.join(", ") || "none" : "any"}`,
    ...(p.unit_caps?.length ? [`unit caps:       ${unitCapsText(p.unit_caps)} (sends of a token with no price, read by the spending authority when it is on)`] : []),
    `Sato Hub checks: ${p.check_gate && p.check_gate !== "off" ? `stop a spend on "${p.check_gate === "caution" ? "caution or no" : "no"}"${p.on_check_unavailable ? ` · if a check can't run: ${p.on_check_unavailable}` : ""}` : "inform only"}`,
    `approval:        ${p.approval === "ask" ? "ask the owner before every spend" : "act within the limits"}`,
    `purchases:       ${purchasesAsk(p) ? `ask the owner first${p.purchase_approval === "auto" ? " (because approval is ask: purchases buy on their own only when both are auto)" : `${p.purchase_approval ? "" : " (the default)"}; \`policy set --purchases auto${practiceFlag()}\` lets them go through on their own`}` : "buy within the limits"} (gift cards, checkouts, and links paid through buy)`,
    `trade warnings:  ${warningsText(p)}`,
    `bridges:         ${bridgesEnabled(p) ? "on (the agent's own funds, between its own chains; shares the spending limits)" : `off (\`policy set --bridges on${practiceFlag()}\` turns them on)`}`,
    `mcp actions:     ${mcpActionsOn(p) ? `on (\`sato-agent mcp\` offers action tools, inside these choices; \`mcp actions off${practiceFlag()}\` turns them off)` : `off (\`mcp actions on${practiceFlag()}\` turns them on)`}`,
    perpsLine(p),
    ...(typeof p.max_gas_usd_per_tx === "number" ? [`network fee cap: $${p.max_gas_usd_per_tx} per EVM transaction (\`policy set --max-gas-usd-per-tx${practiceFlag()}\`); network fees are not in the USD limits`] : []),
    `swaps:           ${!swapsEnabled(p) ? `off (\`policy set --swaps on${practiceFlag()}\` turns them on)` : `on · ${Number.isInteger(p.max_slippage_bps) ? `slippage up to ${p.max_slippage_bps} bps` : "slippage chosen per trade"} · ${Number.isInteger(p.max_trades_per_day) ? `${p.max_trades_per_day} per 24 hours` : "no trade cap"}`}`,
  ].join("\n");
}
