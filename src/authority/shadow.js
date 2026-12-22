// Shadow mode (SATO_AGENT_AUTHORITY=shadow): after today's ledger has decided a send, an x402 payment or a swap, ask the
// authority the same question from the same lines, and write both answers to <kit home>/authority-shadow.jsonl. It decides
// nothing, reserves nothing and writes nowhere else. A fault here is swallowed: the spend goes exactly as the ledger said.

import fs from "node:fs";
import { join } from "node:path";
import { ensureHome, home } from "../store.js";
import { checkAgainstGrant } from "./check.js";
import { grantFromPolicy, jobsFromRows, termsFromSpend } from "./import.js";

export const shadowFile = () => join(home(), "authority-shadow.jsonl");

/** The three decision points, by the ledger's kind of spend. */
const POINTS = Object.freeze({ send: "send", x402: "pay", swap: "swap" });

/**
 * The authority's refusals for one reservation the ledger just judged, from the same things it read. As in the ledger, the spend
 * must fit both the policy on disk and the one the caller planned with.
 * @param {object} seen  `{ spend, policy, policyText, rows, bad, problems, paused_until, stopped, now }`.
 */
export function shadowDecision({ spend, policy = null, policyText = null, rows = [], bad = [], problems = [], paused_until = null, stopped = false, now }) {
  const frozen = [...problems];
  if (bad.length) frozen.push({ rule: "ledger_unreadable", message: "the spend ledger has unreadable lines" });
  const policies = [];
  try {
    if (policyText !== null) policies.push(JSON.parse(policyText));
  } catch {
    frozen.push({ rule: "policy_unreadable", message: "the limits file cannot be read" });
  }
  if (policy) policies.push(policy);
  const terms = termsFromSpend(spend);
  const { jobs } = jobsFromRows(rows);
  const out = [];
  for (const p of policies.length ? policies : [null]) {
    const grant = grantFromPolicy(p, now);
    const unusable = p && !grant ? [{ rule: "policy_invalid", message: "the limits file has fields the kit never writes" }] : [];
    for (const r of checkAgainstGrant(grant, terms, { now, jobs, stopped, paused_until, frozen: [...frozen, ...unusable] })) if (!out.some((x) => x.rule === r.rule)) out.push(r);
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
    ensureHome();
    fs.appendFileSync(shadowFile(), `${JSON.stringify(line)}\n`, { mode: 0o600 });
    return line;
  } catch {
    return null;
  }
}
