// The job record and its terms. The terms are what the owner's grant is checked against and what a job id is bound to: the
// same id with other terms is a conflict, never a second job.

import { createHash, randomUUID } from "node:crypto";

/**
 * @typedef {object} Terms
 * @property {string|null} account     The wallet or account that pays.
 * @property {string|null} chain
 * @property {string} operation        "send", "x402", "swap", "bridge", "order", "checkout", or a named risk-reducing one.
 * @property {string|null} asset       What is paid with: a token address, or a symbol.
 * @property {string|null} amount_units  The amount in the token's smallest unit, as a string of digits.
 * @property {number|null} decimals
 * @property {number|null} usd         null: no price. Never read as 0.
 * @property {string|null} payee
 * @property {string|null} venue
 * @property {number|null} max_cost_usd      The most that may leave, fees included.
 * @property {string|null} min_received_units
 * @property {string|null} expires_at        ISO time after which the job may not be sent.
 * @property {number|null} slippage_bps
 * @property {string|null} request_digest    For a paid request: a digest of what was asked for.
 *
 * @typedef {object} Job
 * @property {string} job_id
 * @property {string} owner_scope
 * @property {"cli"|"mcp"|"library"} client
 * @property {string} created_at
 * @property {Terms} terms
 * @property {string} terms_digest
 * @property {number} grant_revision
 * @property {"reserved"|"dispatched"|"held"|"settled"|"failed"|"refused"} state
 * @property {{usd_micro: number, at: string}|null} reservation
 * @property {string|null} provider_ref
 * @property {{at: string, state: string}[]} steps
 * @property {string} [dispatched_at]
 * @property {string} [counted_at]     Set when settled: the time the spend is counted at.
 * @property {object|null} [receipt]
 */

export const CLIENTS = Object.freeze(["cli", "mcp", "library"]);

const TEXT = ["account", "chain", "operation", "asset", "payee", "venue", "request_digest"];
const UNITS = ["amount_units", "min_received_units"];
const NUMBERS = ["usd", "max_cost_usd", "decimals", "slippage_bps"];
export const TERM_FIELDS = Object.freeze([...TEXT, ...UNITS, ...NUMBERS, "expires_at"]);

/** An address compares without case when it is an EVM one (a Solana address is case-sensitive), as src/policy.js does. */
export const norm = (a) => (typeof a === "string" && a.startsWith("0x") ? a.toLowerCase() : a);

/** The terms in one shape, so that the digest does not depend on who wrote them. Throws TypeError on anything it cannot bind. */
export function normalizeTerms(input) {
  if (!input || typeof input !== "object") throw new TypeError("a job needs terms");
  const unknown = Object.keys(input).filter((k) => !TERM_FIELDS.includes(k));
  if (unknown.length) throw new TypeError(`unknown term(s): ${unknown.join(", ")}`);
  const out = {};
  for (const k of TERM_FIELDS) {
    let v = input[k] ?? null;
    if (v !== null) {
      if (UNITS.includes(k)) {
        if (typeof v === "bigint") v = v.toString();
        if (typeof v !== "string" || !/^\d+$/.test(v)) throw new TypeError(`terms.${k} must be a whole number in the token's smallest unit, as a string`);
        v = BigInt(v).toString();
      } else if (NUMBERS.includes(k)) {
        if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new TypeError(`terms.${k} must be a number of 0 or more`);
      } else if (typeof v !== "string" || !v) throw new TypeError(`terms.${k} must be text`);
      else if (k === "expires_at") {
        if (!Number.isFinite(Date.parse(v))) throw new TypeError("terms.expires_at must be an ISO time");
      } else if (k === "payee" || k === "asset" || k === "account") v = norm(v);
    }
    out[k] = v;
  }
  if (!out.operation) throw new TypeError("terms.operation is needed");
  return out;
}

const canonical = (v) => (v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])])) : v);
export const termsDigest = (terms) => createHash("sha256").update(JSON.stringify(canonical(terms))).digest("hex");

/** What a job holds of the dollar limits, in whole micro-dollars: the larger of its value and its most-that-may-leave. */
export const chargedMicro = (terms) => (terms.usd === null ? 0 : Math.max(Math.round(terms.usd * 1e6), terms.max_cost_usd === null ? 0 : Math.round(terms.max_cost_usd * 1e6)));

/** A new record for `terms` (already normalized). @returns {Job} */
export function newJob({ job_id, owner_scope, client, terms, revision, now, state, usd_micro, rules, exception }) {
  const at = new Date(now).toISOString();
  return {
    ...(exception ? { exception } : {}),
    job_id: job_id ?? randomUUID(),
    owner_scope,
    client,
    created_at: at,
    terms,
    terms_digest: termsDigest(terms),
    grant_revision: revision,
    state,
    reservation: state === "refused" ? null : { usd_micro, at },
    provider_ref: null,
    steps: [{ at, state, ...(rules ? { rules } : {}) }],
  };
}
