// The owner's limits, a waiting raise and a pause, in words.

import { roundUsd } from "../amount.js";
import { evmChainKeys, labelOf } from "../chains.js";
import { lastLedgerRepair, PAUSE_ENDED } from "../integrity.js";
import { spentLast24h } from "../ledger.js";
import { bridgesEnabled, isLegacyBridgesOff, isLegacySwapsOff, pendingRaises, perpsOn, purchasesAsk, swapsEnabled, UNPAUSE_MAX_USD_PER_DAY, UNPAUSE_MAX_USD_PER_TX, unitCapsText } from "../policy.js";
import { modulesOf } from "../modules.js";
import { clean } from "../text.js";
import { limitText, untilText } from "./io.js";

// Perps (Hyperliquid) show in the choices only once the owner set any perps part: an agent that never chose perps hears nothing of them.
export const PERP_KEYS = ["perps_off", "perp_markets", "max_perp_notional_per_order", "max_perp_notional_per_day", "max_perp_leverage", "max_perp_orders_per_day"];

export const perpsLine = (p) => {
  const usd = (v) => (v === undefined ? "not set" : v === null ? "no limit" : `$${v}`);
  const lev = Number.isInteger(p.max_perp_leverage) && p.max_perp_leverage >= 1 ? `${p.max_perp_leverage}x` : "not set";
  const markets = Array.isArray(p.perp_markets) ? p.perp_markets.join(", ") || "none" : "not set";
  const orders = p.max_perp_orders_per_day === undefined ? "not set" : p.max_perp_orders_per_day === null ? "no cap" : p.max_perp_orders_per_day;
  return `perps:           ${perpsOn(p) ? "on" : "off"} (Hyperliquid, \`perps status\`) · markets ${markets} · notional per order ${usd(p.max_perp_notional_per_order)} · opened per 24 hours ${usd(p.max_perp_notional_per_day)} · leverage ${lev === "not set" ? lev : `up to ${lev}`} (isolated) · orders per 24 hours ${orders}`;
};

export function policyText(p) {
  return [
    `chains:          ${p.chains ? p.chains.join(", ") || "none (until a pending change takes effect)" : "base, solana (not chosen yet: a v0.1 policy)"}`,
    ...(Object.hasOwn(p, "modules") ? [`modules:         ${modulesOf(p).join(", ")} (what belongs to another module is refused; \`help\` lists it)`] : []),
    `per transaction: ${limitText(p.max_usd_per_tx)}`,
    `per 24 hours:    ${limitText(p.max_usd_per_day)}`,
    `recipients:      ${p.allow_recipients ? p.allow_recipients.join(", ") || "none (until a pending change takes effect)" : "any"}`,
    ...(p.unit_caps?.length ? [`unit caps:       ${unitCapsText(p.unit_caps)} (sends of a token with no price, read by the spending authority when it is on)`] : []),
    `Sato Hub checks: ${p.check_gate && p.check_gate !== "off" ? `stop a spend on "${p.check_gate === "caution" ? "caution or no" : "no"}"${p.on_check_unavailable ? ` · if a check can't run: ${p.on_check_unavailable}` : ""}` : "inform only"}`,
    `approval:        ${p.approval === "ask" ? "ask the owner before every spend" : "act within the limits"}`,
    `purchases:       ${purchasesAsk(p) ? `ask the owner first${p.purchase_approval === "auto" ? " (because approval is ask: purchases buy on their own only when both are auto)" : p.purchase_approval ? "" : " (the default)"}` : "buy within the limits"} (gift cards, checkouts, and links paid through buy)`,
    `bridges:         ${bridgesEnabled(p) ? "on (the agent's own funds, between its own chains; shares the spending limits)" : `off${isLegacyBridgesOff(p) ? " (this policy is from before v0.5; bridging was never turned on)" : ""} (\`policy set --bridges on\` turns them on)`}`,
    // Shown only once the owner has spoken of it, so an older policy reads as it did.
    ...(Object.hasOwn(p, "mcp_actions") ? [`mcp actions:     ${p.mcp_actions === true ? "on (`sato-agent mcp` offers action tools, inside these limits)" : "off"}`] : []),
    ...(PERP_KEYS.some((k) => Object.hasOwn(p, k)) ? [perpsLine(p)] : []),
    ...(typeof p.max_gas_usd_per_tx === "number" ? [`network fee cap: $${p.max_gas_usd_per_tx} per EVM transaction (\`policy set --max-gas-usd-per-tx\`); network fees are not in the USD limits`] : []),
    `swaps:           ${!swapsEnabled(p) ? `off${isLegacySwapsOff(p) ? " (this policy is from before v0.3 and never had swaps on; \`policy set --swaps on\` turns them on)" : ""}` : `on · ${Number.isInteger(p.max_slippage_bps) ? `slippage up to ${p.max_slippage_bps} bps` : "slippage chosen per trade"} · ${Number.isInteger(p.max_trades_per_day) ? `${p.max_trades_per_day} per 24 hours` : "no trade cap"}`}`,
  ].join("\n");
}

/** Why a pause exists, in the owner's words: what started it and what the kit cannot see. */
export function pauseWhy(cause, at) {
  const when = at ? ` at ${at}` : "";
  if (cause === "upgrade") return `the upgrade sealed this folder's older spend record${when}. Nothing tells a real older record from one deleted and rewritten by hand, so spending waits 24 hours, once.`;
  if (cause === "repair") return `a repair${when} found a spend record that could be missing lines (or kept a wallet file the kit did not create). Missing lines could hide spends, so spending waits 24 hours.`;
  if (cause === "restore") return `the wallet was restored into this folder${when}. The kit cannot see what it spent before, so spending waits 24 hours.`;
  return "the kit cannot see everything this wallet spent before, so spending waits 24 hours.";
}

/** The `unpause` lines the kit still trusts: those after the latest repair of a broken ledger (src/integrity.js reads them the same way). */
export const trustedPauseEnds = (rows) => rows.slice(lastLedgerRepair(rows) + 1).filter((e) => e.kind === "integrity" && e.status === PAUSE_ENDED);

/** What `unpause` prints before the owner's yes: exactly what it would do, and what the approval code does and does not prove. */
export function unpauseCard(plan) {
  const w = plan.wallet;
  const spent = spentLast24h();
  return [
    "UNPAUSE: end the 24-hour pause now. Nothing changes until the owner approves.",
    `paused until:    ${plan.paused_until} (${untilText(plan.paused_until)})`,
    `why it exists:   ${pauseWhy(plan.cause, plan.paused_at)}`,
    w ? `wallet:          ${w.evm} (${evmChainKeys().map(labelOf).join(", ")}) · Solana ${w.solana} (the same wallet; unpause never changes it)` : null,
    "what it does:    the pause ends now and spending can start again, under the limits below. The pause and this decision both stay in the ledger.",
    plan.after
      ? `limits in force at once (${plan.applied.length ? `from this folder's older record, never looser; at most $${UNPAUSE_MAX_USD_PER_TX} per transaction and $${UNPAUSE_MAX_USD_PER_DAY} per 24 hours before their time` : "the ones in force now, unchanged"}):`
      : "limits:          none are set. Nothing is spent until the owner sets them, and the first `policy set` here waits 24 hours, like a raise: unpause never shortens that wait.",
    ...(plan.after ? policyText(plan.after).split("\n").map((l) => `  ${l}`) : []),
    plan.applied.length ? `comes into force now instead of later:\n${plan.applied.map((a) => `  ${clean(a.change, 300)}${a.capped_at !== undefined ? ` (capped at $${a.capped_at}; the recorded limit takes effect ${a.was_effective_at})` : a.was_effective_at ? ` (was due ${a.was_effective_at})` : ""}`).join("\n")}` : null,
    plan.applied.length && plan.cause === "upgrade" ? `where they come from: this folder's older record, from before the upgrade. The kit cannot prove the owner wrote that record, so approve only if you set these limits yourself. The most that can come into force early is $${UNPAUSE_MAX_USD_PER_TX} per transaction and $${UNPAUSE_MAX_USD_PER_DAY} per 24 hours.` : null,
    plan.still_pending.length ? `still waiting on its own time (unpause brings forward at most $${UNPAUSE_MAX_USD_PER_TX} per transaction and $${UNPAUSE_MAX_USD_PER_DAY} per 24 hours, never approval, purchases or Sato Hub check settings, and nothing set after a restore or a repair):\n${plan.still_pending.map((q) => `  ${clean(q.change, 300)} (takes effect ${q.effective_at})`).join("\n")}` : null,
    `spent in the last 24 hours: $${roundUsd(spent.usd)}. Kept as it is: unpause never resets it. It counts only what this folder's record shows; spends the record cannot see are not in it.`,
    "Only approve if YOU asked for this. The code shows only that the owner saw this plan and said yes in this chat; an agent that has the code could pass it too.",
  ].filter(Boolean);
}

/** One line per raise still waiting. Shown by status, policy show and before every spend, so the owner meets it in the normal flow. */
export const pendingLines = (p) => pendingRaises(p).map((q) => `⚠ RAISE PENDING: ${clean(q.change, 300)}. It takes effect at ${q.effective_at} (${untilText(q.effective_at)}); until then the current limits apply. \`policy cancel\` cancels it.`);

/** What the agent tells the owner, in these words, when a raise is queued. */
export const raiseAnnouncement = (queued) =>
  `A change that lets me do more was requested: ${queued.map((q) => `${q.change} (takes effect ${q.effective_at})`).join("; ")}. Until then your current limits apply. If you did not ask for this, say 'cancel the raise' and I will run policy cancel.`;
