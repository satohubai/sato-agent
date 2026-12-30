// What the kit says about a trade that looks like a bad deal. The kit checks and tells; the owner chooses.
//
// A warning is `{ code, severity, message }` (and `target` where it is about one part of the trade), in the words Sato Hub's swap answer
// uses, so both sides read the same. It is never a refusal. `info` is shown and recorded. `caution` and `high` follow the owner's
// `trade_warnings`: on "ask" (the default) the trade waits for their yes, for exactly that trade; on "auto" it goes ahead, and the
// same warnings are in the text, the JSON and the ledger row. A trade that cannot work, or that would take something it does not say, is
// not a warning: the chain modules refuse it.
//
// Used by swaps, bridges, sends of a token with no price, and automation runs, so all four speak the same way.

import { tradeWarningsAsk } from "../policy.js";
import { clean } from "../text.js";

/** How much of the trade's value a finding is about, in percent: caution from here, high from here. The one place for these figures. */
export const SEVERITY_PCT = Object.freeze({ caution: 3, high: 10 });
const RANK = Object.freeze({ high: 0, caution: 1, info: 2 });

/** The severity of a figure in percent. A figure the kit could not read is `caution`: nothing is known about it. */
export function severityOf(pct) {
  if (typeof pct !== "number" || !Number.isFinite(pct)) return "caution";
  if (pct >= SEVERITY_PCT.high) return "high";
  return pct >= SEVERITY_PCT.caution ? "caution" : "info";
}

/** The command that ends the questions, said wherever a warning stops a trade. */
export const TRADE_WARNINGS_AUTO = "sato-agent policy set --trade-warnings auto";
export const STOP_ASKING_LINE = `To let flagged trades go ahead without asking (each warning is still shown and recorded): ${TRADE_WARNINGS_AUTO}`;

/**
 * One finding of the kit's own. `approvalCode` is what an approval binds: it can carry the figure the owner saw, as a band
 * ("..._upto_5pct") or exact ("..._at_16bps"). The public `code` is the same name without it, so it is stable.
 */
export const finding = (approvalCode, severity, message) => ({ code: approvalCode.replace(/_(?:upto_\d+pct|at_\d+bps)$/, ""), approval_code: approvalCode, severity, message });

/**
 * The Hub warnings that are shown and never ask by themselves, whatever their severity: a swap that carried one went through without a
 * question before the Hub sent warnings, so it still does. Three kinds: "there is no record", the Hub's own `caution` on a part
 * of the trade, and the ones about a recipient this kit never sends (the output always goes to the agent's own wallet, which the kit
 * checks in the transaction itself). The rest ask by their severity; so does a code the kit does not know.
 */
export const HUB_SHOWN_ONLY = Object.freeze([
  "token_out_unknown", "token_in_unknown", "venue_unknown", "recipient_no_record",
  "token_out_caution", "token_in_caution", "venue_caution", "recipient_caution",
  "recipient_not_given", "recipient_not_applied", "venue_no_transaction",
]);
/** On Solana the kit builds through Jupiter whatever the Hub's checks said, so there these were never a stop either. */
export const HUB_SHOWN_ONLY_ON_SOLANA = Object.freeze(["checks_did_not_run", "recipient_lookup_incomplete", "recipient_marks_not_read"]);
const MAX_HUB_WARNINGS = 20;

/** The `warnings` of Sato Hub's swap answer as findings, in its own words, cleaned as outside text. A missing or odd field is no warning. */
export function hubFindings(raw, { chain } = {}) {
  if (!Array.isArray(raw)) return [];
  const quiet = new Set(chain === "solana" ? [...HUB_SHOWN_ONLY, ...HUB_SHOWN_ONLY_ON_SOLANA] : HUB_SHOWN_ONLY);
  return raw
    .filter((w) => w && typeof w === "object" && !Array.isArray(w))
    .slice(0, MAX_HUB_WARNINGS)
    .map((w) => {
      const code = clean(typeof w.code === "string" ? w.code : "", 80) || "unnamed";
      const said = (key, max) => (typeof w[key] === "string" && w[key].trim() ? { [key]: clean(w[key], max) } : {});
      return {
        code,
        approval_code: `hub_${code}`,
        severity: Object.hasOwn(RANK, w.severity) ? w.severity : "caution",
        message: clean(typeof w.message === "string" ? w.message : "", 600) || `Sato Hub sent the warning "${code}" with no text`,
        ...said("target", 80),
        ...said("rule", 80),
        ...said("what_to_check", 300),
        ...(quiet.has(code) ? { asks: false } : {}),
      };
    });
}

/** Each finding once: the first with a given approval code (and target) stays. */
export function mergeFindings(...lists) {
  const seen = new Set();
  const key = (f) => `${f.approval_code}|${f.target ?? ""}`;
  return lists.flat().filter((f) => !seen.has(key(f)) && seen.add(key(f)));
}

/** The findings that ask the owner when they are asked about flagged trades: caution and high, less the ones that are only shown. */
export const askingFindings = (findings) => (findings ?? []).filter((f) => f.severity !== "info" && f.asks !== false);

/**
 * The findings that stop THIS owner's trade for their yes. None when they chose "auto", but for an owner who approves every trade a fee
 * above the published rate still does: the approval they gave states that rate as the most it covers.
 */
export const stoppingFindings = (policy, findings) =>
  tradeWarningsAsk(policy) ? askingFindings(findings) : policy?.approval === "ask" ? askingFindings(findings).filter((f) => f.code === "fee_above_tier") : [];

/** Does this trade wait for the owner's yes: they are asked before every spend, or it is flagged and they are asked about flagged trades. */
export const asksOwner = (policy, findings) => policy?.approval === "ask" || stoppingFindings(policy, findings).length > 0;

/** The findings as they are shown, returned and recorded: the public fields only, one cleaned line each, highest first. */
export const warningsOf = (findings) =>
  (findings ?? [])
    .map(({ code, severity, message, target, rule, what_to_check }) => ({
      code: clean(code, 80),
      severity,
      message: clean(message, 600),
      ...(target ? { target } : {}),
      ...(rule ? { rule } : {}),
      ...(what_to_check ? { what_to_check } : {}),
    }))
    .sort((a, b) => RANK[a.severity] - RANK[b.severity]);

/** The lines the warnings are shown in. */
export const warningLines = (warnings) =>
  (warnings ?? []).map((w) => `${w.severity === "info" ? "Note" : `Warning (${w.severity})`}: ${w.message}${w.what_to_check ? ` What to check: ${w.what_to_check}` : ""}`);

/** Did the owner set a limit in dollars? Without one, a value the kit does not know has nothing to be counted against. */
export const dollarLimitsSet = (policy) => typeof policy?.max_usd_per_tx === "number" || typeof policy?.max_usd_per_day === "number";

/** The finding for a spend whose dollar value is not known, or none when the owner set no limit in dollars. `what`: "This swap". */
export const uncountedFindings = (policy, what, why) =>
  dollarLimitsSet(policy)
    ? [finding("not_counted_in_limits", "caution", `${what} cannot be counted against your limits in dollars: ${why}. It is recorded with no dollar value, and your per-transaction and 24-hour limits do not see it.`)]
    : [];
