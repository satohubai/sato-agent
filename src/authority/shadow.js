// Shadow mode (SATO_AGENT_AUTHORITY=shadow, and =on for everything but `send`): after today's ledger has decided a spend, ask
// the authority the same question from the same lines, and write both answers to <kit home>/authority-shadow.jsonl. It decides
// nothing, reserves nothing and writes nowhere else. A fault here is swallowed: the spend goes exactly as the ledger said.

import fs from "node:fs";
import { paths } from "../store.js";
import { checkAgainstGrant } from "./check.js";
import { grantFromPolicy, jobsFromRows, termsFromSpend } from "./import.js";
import { authorityMode, decidingJobs, sendTerms } from "./send.js";
import { appendShadow } from "./shadow-log.js";

export { shadowFile } from "./shadow-log.js";

/** The decision points, by the ledger's kind of spend. Perp orders are logged where they are recorded (src/ledger.js). */
const POINTS = Object.freeze({ send: "send", x402: "pay", swap: "swap", bridge: "bridge", order: "order", checkout: "checkout" });

/**
 * The authority's refusals for one reservation the ledger just judged, from the same things it read. As in the ledger, the spend
 * must fit both the policy on disk and the one the caller planned with.
 * @param {object} seen  `{ spend, policy, policyText, rows, jobs, bad, problems, paused_until, stopped, now }`; `jobs`, when the
 *   authority has its own, is used in place of the ones read from `rows`.
 */
export function shadowDecision({ spend, policy = null, policyText = null, rows = [], jobs: own = null, bad = [], problems = [], paused_until = null, stopped = false, now }) {
  const frozen = [...problems];
  if (bad.length) frozen.push({ rule: "ledger_unreadable", message: "the spend ledger has unreadable lines" });
  const policies = [];
  try {
    if (policyText !== null) policies.push(JSON.parse(policyText));
  } catch {
    frozen.push({ rule: "policy_unreadable", message: "the limits file cannot be read" });
  }
  if (policy) policies.push(policy);
  // A send carries the owner's approval of it, as the authority gets it when it decides (src/authority/send.js).
  const { terms, exception } = spend.kind === "send" ? sendTerms(spend) : { terms: termsFromSpend(spend), exception: undefined };
  const jobs = own ?? jobsFromRows(rows).jobs;
  const out = [];
  for (const p of policies.length ? policies : [null]) {
    const grant = grantFromPolicy(p, now);
    const unusable = p && !grant ? [{ rule: "policy_invalid", message: "the limits file has fields the kit never writes" }] : [];
    for (const r of checkAgainstGrant(grant, terms, { now, jobs, stopped, paused_until, frozen: [...frozen, ...unusable], exception })) if (!out.some((x) => x.rule === r.rule)) out.push(r);
  }
  return out;
}

/** Compare and write one line. Never throws. Returns the line, or null when this spend is not one of the three or it failed. */
export function shadowReserve(seen) {
  try {
    const point = POINTS[seen.spend?.kind];
    if (!point) return null;
    const rules = (list) => [...new Set(list.map((r) => r.rule))];
    const old_rules = rules(seen.refusals);
    const line = {
      ts: new Date(seen.now).toISOString(),
      point,
      chain: seen.spend.chain ?? null,
      usd: seen.spend.unpriced === true ? null : (seen.spend.usd ?? null),
      old_decision: old_rules.length ? "refuse" : "allow",
      old_rules,
      new_decision: null,
      new_rules: [],
      agree: null,
      // The ledger's own "this request was already paid" refusals. The authority knows a repeat by its job id, so these are
      // written down and not compared.
      ...(seen.repeated?.length ? { repeated_rules: rules(seen.repeated) } : {}),
    };
    try {
      line.new_rules = rules(shadowDecision(seen));
      line.new_decision = line.new_rules.length ? "refuse" : "allow";
      line.agree = line.old_decision === line.new_decision;
    } catch (err) {
      line.error = String(err?.name ?? "Error"); // the name only: a message could quote a file
    }
    return appendShadow(line);
  } catch {
    return null;
  }
}

/**
 * A spend the kit refused before it got as far as the reservation. With what it was about to spend (`spend`), the authority is
 * asked too, over the ledger's `rows`, so it sees what the 24 hours already hold; without it the line says it was not compared.
 * Never throws.
 */
export function shadowRefusal({ point, spend = null, rules, rows = [], now = Date.now() }) {
  try {
    const line = { ts: new Date(now).toISOString(), point, stage: "before_reserve", chain: spend?.chain ?? null, usd: spend?.usd ?? null, old_decision: "refuse", old_rules: [...new Set(rules)], new_decision: null, new_rules: [], agree: null };
    if (spend && POINTS[spend.kind] && typeof spend.usd === "number") {
      let policyText = null;
      try {
        policyText = fs.readFileSync(paths.policy(), "utf8");
      } catch {
        /* no limits file */
      }
      // Where the authority decides (`send`, switch on), it is asked over its own record: a hold the owner cleared there is free.
      const jobs = authorityMode() === "on" && spend.kind === "send" ? decidingJobs(rows) : null;
      line.new_rules = [...new Set(shadowDecision({ spend, policyText, rows, jobs, now }).map((r) => r.rule))];
      line.new_decision = line.new_rules.length ? "refuse" : "allow";
      line.agree = line.new_decision === "refuse";
    }
    return appendShadow(line);
  } catch {
    return null;
  }
}
