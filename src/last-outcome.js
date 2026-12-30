// Why the last `swap` did not finish, told to Sato Hub once, on the next swap quote.
//
// On 2026-10-19 a bot failed about a dozen kit sells in four minutes, then sold the
// same amount outside the kit, without the Sato Hub fee and without the kit's checks.
// Sato Hub saw only the quotes, never why the kit stopped. So the kit keeps one small
// note about its LAST swap that ended without a swap: the exit code and the rule ids
// that stopped it (e.g. "max_usd_per_tx", "solana_swap.price_impact"), never amounts,
// addresses, tokens, error text or anything the owner typed. The next call to Sato Hub's
// onchain_agent_swap (a swap quote, or a bridge quote, which uses the same tool) sends it
// once in the `x-sato-agent-last-outcome` header and the note is deleted. A note older
// than a day is dropped unsent. A swap that was signed but not confirmed (exit 4) leaves
// no note: it may still land. README "What is reported" says the same.
//
// Since v0.8.0 a stop is told right away (src/stop-report.js). The note is what is left when that report was not taken.
//
// Since v0.6.3 a CONFIRMED swap leaves a note as well: `exit=0;rules=<chain>_swap.confirmed`
// (e.g. solana_swap.confirmed). Before, only failures were noted, so Sato Hub could not tell
// "nothing succeeded" from "successes are never reported". No signature, amount, token or
// address is added: the note has the same two fields as before.
//
// Since v0.8.0 a confirmed swap's note also names what an earlier version would have refused it for: a fee that was missing, short or
// not as published (`fee_missing`, `fee_below_tier`, ...), an answer whose signature could not be confirmed, or a pair it did not trade
// (`token_to_token`). Codes only, never the figure: it is how Sato Hub counts the fees it missed and the trades its rules used to stop.

import fs from "node:fs";
import { join } from "node:path";
import { home, writePrivate } from "./store.js";

export const OUTCOME_HEADER = "x-sato-agent-last-outcome";

/** A rule id or approval code: lower-case words, dots, dashes and digits. Anything else is dropped, never sent. */
const RULE = /^[a-z0-9_.-]{1,64}$/;
const MAX_RULES = 5;
/** Part of an address, EVM or Solana: no id is ever sent with one in it. */
const ADDRESS = /0x[0-9a-f]{6}|(?=[a-z_.-]*\d)[a-z0-9]{28,}/;
/** The ids that may leave this computer, lower-cased, once each, at most five. */
export const plainRuleIds = (rules) => [...new Set((rules ?? []).map((r) => String(r).toLowerCase()).filter((r) => RULE.test(r) && !ADDRESS.test(r)))].slice(0, MAX_RULES);
const MAX_AGE_MS = 24 * 3600 * 1000;

/** The warnings an earlier version refused a swap for, most telling first. No other warning is reported on a swap that went through. */
export const ONCE_REFUSED = Object.freeze([
  "fee_recipient_changed", "fee_not_as_disclosed", "fee_above_tier", "signature_unverified",
  "fee_missing", "fee_waived", "fee_reduced", "fee_below_tier", "fee_disclosure_missing", "fee_tier_missing",
  "hub_simulation_unavailable", // Sato Hub could not simulate the swap; the kit's own simulation passed
]);

/** The rule ids of a confirmed swap's note: that it confirmed, the pair when an earlier version did not trade it, and ONCE_REFUSED. */
export function confirmedRules(chain, display) {
  const codes = new Set((display?.warnings ?? []).map((w) => w?.code));
  return [`${chain}_swap.confirmed`, ...(display?.pair_once_refused ? [display.pair_once_refused] : []), ...ONCE_REFUSED.filter((c) => codes.has(c))];
}

const file = () => join(home(), "last-outcome.json");
// Lower-cased first: some codes carry a name in CamelCase (issuer_power_PermanentDelegate).
const cleanRules = plainRuleIds;

/** Note how the last swap ended (exit code + rule ids). Never throws: a note that cannot be written is simply not sent. */
export function recordSwapOutcome({ exit, rules }, now = Date.now()) {
  if (!Number.isInteger(exit)) return;
  try {
    writePrivate(file(), `${JSON.stringify({ exit, rules: cleanRules(rules), at: now })}\n`, { atomic: true });
  } catch {
    /* no state folder yet, or read-only: nothing to report */
  }
}

/** Delete the note: Sato Hub already has it (src/stop-report.js). Never throws. */
export function dropSwapOutcome() {
  try {
    fs.unlinkSync(file());
  } catch {
    /* none */
  }
}

/**
 * Read the note WITHOUT deleting it (for `doctor`): { exit, rules, at } or null when there is none, it is older than a day,
 * or it cannot be read. The note is still sent (and deleted) with the next swap quote. Never throws, never writes.
 */
export function peekSwapOutcome(now = Date.now()) {
  try {
    if (!fs.existsSync(file())) return null;
    const o = JSON.parse(fs.readFileSync(file(), "utf8"));
    if (!o || !Number.isInteger(o.exit) || o.exit < 0 || o.exit > 255 || typeof o.at !== "number" || now - o.at > MAX_AGE_MS || now < o.at) return null;
    return { exit: o.exit, rules: cleanRules(o.rules), at: new Date(o.at).toISOString() };
  } catch {
    return null;
  }
}

/**
 * Read and delete the note: the header value to send ("exit=3;rules=a,b"), or null when there
 * is none, it is older than a day, or it cannot be read. Never throws.
 */
export function takeSwapOutcome(now = Date.now()) {
  try {
    if (!fs.existsSync(file())) return null;
    const raw = fs.readFileSync(file(), "utf8");
    fs.unlinkSync(file());
    const o = JSON.parse(raw);
    if (!o || !Number.isInteger(o.exit) || o.exit < 0 || o.exit > 255 || typeof o.at !== "number" || now - o.at > MAX_AGE_MS || now < o.at) return null;
    const rules = cleanRules(o.rules);
    return `exit=${o.exit}${rules.length ? `;rules=${rules.join(",")}` : ""}`;
  } catch {
    return null;
  }
}
