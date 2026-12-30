// SATO_AGENT_AUTHORITY=on: the authority decides `send`, beside the ledger. src/ledger.js calls in here, under its own lock:
//
//   authorizeSend()  after the ledger judged: reserve the job (or refuse). The stricter of the two answers wins.
//   trackSend()      the ledger row that stands for the job
//   mirrorRow()      before each later ledger line of that row: "signed" dispatches, "confirmed" settles, "failed" releases
//
// The ledger's lines are written exactly as before. Whatever ends without a final line is held (or, never sent, released) when
// the process ends, and syncJobs() catches up with what `reconcile` or a crash left behind.

import fs from "node:fs";
import { Refused } from "../errors.js";
import { currentJob, newJobId, validJobId } from "../jobs.js";
import { checkAgainstGrant } from "./check.js";
import { normalizeGrant, unitsUsed } from "./grants.js";
import { createAuthority } from "./index.js";
import { grantFromPolicy, jobsFromRows, missingJobs, termsFromSpend } from "./import.js";
import { appendShadow } from "./shadow-log.js";
import { apply, jobKey, OPEN } from "./state.js";
import { baseFile, journalFile, load } from "./journal.js";

export const authorityMode = () => (["on", "shadow"].includes(process.env.SATO_AGENT_AUTHORITY) ? process.env.SATO_AGENT_AUTHORITY : "off");

const refusal = (rule, message, observed = null) => ({ rule, limit: null, observed, message });

/** What the `send` command knows and the ledger line does not: the exact units, and that the owner approved this very send. */
let noted = {};
export const noteSendTerms = (facts) => void (noted = { ...noted, ...facts });

/**
 * The terms of the send this run is making, with what `send` noted, and the one-time exception when the owner approved this very
 * send of a token with no price. The same for the authority when it decides (on) and when it only answers beside the ledger (shadow).
 */
export function sendTerms(spend) {
  const terms = termsFromSpend(spend);
  if (noted.amount_units !== undefined) terms.amount_units = String(noted.amount_units);
  if (noted.decimals !== undefined) terms.decimals = noted.decimals;
  const exception = noted.approved && terms.usd === null && terms.amount_units !== null ? { by: "owner_approval", chain: terms.chain, asset: terms.asset, payee: terms.payee, units: terms.amount_units } : undefined;
  return { terms, exception };
}

const tracked = new Map(); // ledger row id -> job id
let atExit = false;

/** Does a standing unit cap in the policy cover this send, with room left in its 24 hours? Then the owner is not asked for it. */
export function standingCapCovers(policy, plan, rows) {
  const asset = String(plan.asset.address ?? plan.asset.mint ?? plan.asset.symbol);
  const same = (a, b) => (a?.startsWith("0x") ? a.toLowerCase() === String(b).toLowerCase() : a === b);
  const cap = (policy?.unit_caps ?? []).find((c) => c.chain === plan.chain && same(c.asset, asset) && (c.per_tx_units === null || c.per_tx_units === undefined || plan.units <= BigInt(c.per_tx_units)));
  if (!cap) return false;
  const own = fs.existsSync(journalFile()) || fs.existsSync(baseFile()) ? createAuthority().jobs() : null;
  // With no record yet, the whole history the first import would take; else the record and what the ledger has beside it.
  const jobs = own === null ? jobsFromRows(rows).jobs : [...own, ...missingJobs(own, rows)];
  const [wanted] = normalizeGrant({ ...grantFromPolicy(policy), unit_caps: [cap] }).unit_caps;
  return unitsUsed(jobs, wanted, Date.now()) + plan.units <= BigInt(cap.per_24h_units);
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
};
const pidOf = (job) => {
  for (const s of [...job.steps].reverse()) {
    const m = /^pid (\d+)$/.exec(s.note ?? "");
    if (m) return Number(m[1]);
  }
  return null;
};

/**
 * Bring the authority's open jobs up to what the ledger lines say now, and hold a job whose command ended without recording an
 * outcome. Only ever moves an open job: nothing final is reopened.
 */
export function syncJobs(authority, rows) {
  const jobOfRow = new Map();
  for (const r of rows) if (typeof r?.job_id === "string" && typeof r.id === "string") jobOfRow.set(r.job_id, r.id);
  const ledger = new Map(jobsFromRows(rows).jobs.map((j) => [j.job_id, j]));
  for (const job of authority.jobs()) {
    if (!OPEN.includes(job.state)) continue;
    const key = job.job_id.startsWith("ledger:") ? job.job_id : `ledger:${jobOfRow.get(job.job_id)}`;
    const line = ledger.get(key);
    if (line?.state === "settled") {
      if (job.state === "reserved") authority.unknown(job.job_id, { reason: "the ledger shows it happened" });
      // Counted from the time of the ledger's reservation, as the ledger counts it: `reconcile` proving an old spend days later
      // does not count it for another 24 hours.
      authority.settle(job.job_id, { proof: "ledger", provider_ref: line.provider_ref ?? undefined, settled_at: line.counted_at });
    } else if (line?.state === "failed") {
      authority.fail(job.job_id, { proof: job.state === "reserved" ? "not_sent" : "cannot_settle", reason: "released in the ledger" });
    } else if (job.state === "dispatched" && pidOf(job) !== null && !alive(pidOf(job))) {
      authority.unknown(job.job_id, { reason: "the command that sent it ended before it recorded the outcome" });
    }
  }
}

/** The record without the lock. A writer in the middle of a change can make one reading disagree with itself, so it is read again. */
function recordNow() {
  for (let tries = 1; ; tries++) {
    try {
      return load().state;
    } catch (err) {
      if (err?.name !== "AuthorityDamaged" || tries === 3) throw err;
    }
  }
}

/**
 * The authority's jobs as syncJobs() would leave them, worked out in memory: nothing is locked or written, so the read-only
 * commands and the MCP server's tools can use it. The next send, or `holds clear`, writes the same down.
 */
export function peekJobs(rows) {
  let state = recordNow();
  const at = new Date().toISOString();
  // What `adopt` would write at the next send.
  if (authorityMode() === "on" && state.imported) for (const job of missingJobs(Object.values(state.jobs), rows)) state = apply(state, { type: "adopted", job, at });
  const change = (job_id, event) => {
    state = apply(state, { ...event, at, key: jobKey("local", job_id) });
  };
  syncJobs(
    {
      jobs: () => Object.values(state.jobs),
      unknown: (id, { reason }) => change(id, { type: "unknown", reason }),
      settle: (id, { proof, provider_ref, settled_at }) => change(id, { type: "settled", proof, provider_ref, counted_at: settled_at ?? state.jobs[jobKey("local", id)].dispatched_at ?? at }),
      fail: (id, { proof, reason }) => change(id, { type: "failed", proof, reason }),
    },
    rows,
  );
  return Object.values(state.jobs);
}

/** peekJobs(), or null while the authority has not taken over the history: then it holds nothing to compare with. */
export const decidingJobs = (rows) => (recordNow().imported ? peekJobs(rows) : null);

/** Take over the kit folder's history, once. Says once how many earlier spends are held. */
function importOnce(authority) {
  if (authority.state().imported) return [];
  const r = authority.importFromLedger();
  if (!r.ok) return r.reason === "frozen" ? r.problems : authority.state().imported ? [] : [refusal("authority_not_imported", `the spending authority could not take over the kit's history (${r.reason}), so it allows nothing`)];
  const held = authority.jobs().filter((j) => j.state === "held").length;
  if (held) console.error(`The spending authority now decides \`send\`. ${held} earlier spend(s) have no recorded outcome and are held: they count against the 24-hour limit until settled or cleared. See them with \`sato-agent holds\`.`);
  return [];
}

/** The grant is what policy.json says now (no file = no limits). False when the file cannot be read as limits. */
function refreshGrant(authority, policyText) {
  let grant = null;
  try {
    grant = grantFromPolicy(policyText === null ? null : JSON.parse(policyText));
  } catch {
    /* unreadable: the ledger refuses it too */
  }
  if (!grant) return false;
  if (JSON.stringify(normalizeGrant(grant)) !== JSON.stringify(authority.state().grant)) authority.setGrant(grant, { by: "owner" });
  return true;
}

const disagreement = (spend, now, oldRules, newRules) =>
  appendShadow({ ts: new Date(now).toISOString(), mode: "on", point: "send", chain: spend.chain ?? null, usd: spend.unpriced === true ? null : (spend.usd ?? null), old_decision: oldRules.length ? "refuse" : "allow", old_rules: oldRules, new_decision: newRules.length ? "refuse" : "allow", new_rules: newRules, agree: Boolean(oldRules.length) === Boolean(newRules.length) });

/**
 * The authority's answer for a send the ledger has just judged. Returns `{ refusals, job_id }`; with no refusals from either
 * side the job is reserved. An authority that cannot be read refuses.
 */
export function authorizeSend({ spend, policyText, ledgerRefusals, rows, now = Date.now() }) {
  const job_id = currentJob()?.id ?? (validJobId(spend.job_id) ? spend.job_id : newJobId());
  const rules = (list) => [...new Set(list.map((r) => r.rule))];
  try {
    const authority = createAuthority({ now: () => now });
    const blocked = importOnce(authority);
    if (blocked.length) return { refusals: blocked, job_id };
    // Nothing is written from a ledger that does not check out: a line added by hand would end a hold.
    if (!ledgerRefusals.some((r) => r.rule === "ledger_tampered" || r.rule === "ledger_unreadable")) syncJobs(authority, rows);
    if (!refreshGrant(authority, policyText)) return { refusals: [refusal("policy_unreadable", "the limits file (policy.json) cannot be read; `sato-agent repair` puts back the last limits the owner set")], job_id };

    const { terms, exception } = sendTerms(spend);
    // Spends made with the switch off are in the ledger only: they count here too. Nothing is written from a ledger that refuses.
    if (!ledgerRefusals.length) authority.adopt(rows);

    if (ledgerRefusals.length) {
      // The ledger refuses already: nothing is reserved. Ask the authority the same, to write down a difference.
      const s = authority.state();
      const jobs = [...Object.values(s.jobs), ...missingJobs(Object.values(s.jobs), rows, now)];
      const theirs = checkAgainstGrant(s.grant, terms, { now, jobs, stopped: s.stop !== null, exception });
      if (!theirs.length) disagreement(spend, now, rules(ledgerRefusals), []);
      return { refusals: [], job_id };
    }
    const res = authority.reserve({ job_id, client: "cli", terms, exception });
    if (res.decision === "refuse") {
      disagreement(spend, now, [], rules(res.refusals));
      return { refusals: res.refusals, job_id };
    }
    if (res.decision === "conflict") return { refusals: res.refusals, job_id };
    // "existing" and still only reserved: nothing was ever sent, and dispatch answers one caller only.
    if (res.decision === "existing" && res.job.state !== "reserved") return { refusals: [refusal("job_exists", `job ${job_id} is ${res.job.state} in the spending authority; it is not sent again. See: sato-agent job ${job_id}`, job_id)], job_id };
    return { refusals: [], job_id };
  } catch (err) {
    if (err?.name === "AuthorityDamaged") return { refusals: [refusal("authority_damaged", err.message)], job_id };
    throw err;
  }
}

/** The job ends with the process: sent with no final line is held, never sent is released. */
function closeOpen() {
  const authority = createAuthority();
  for (const job_id of tracked.values()) {
    try {
      const job = authority.get(job_id);
      if (job?.state === "dispatched") authority.unknown(job_id, { reason: "the command ended without a final outcome" });
      else if (job?.state === "reserved") authority.fail(job_id, { proof: "not_sent", reason: "the command ended before anything was signed for sending" });
    } catch {
      /* the next sync finds it */
    }
  }
}

export function trackSend(rowId, job_id) {
  tracked.set(rowId, job_id);
  if (!atExit) process.on("exit", closeOpen);
  atExit = true;
}

/**
 * Before the ledger writes a later line of a tracked send. "signed" is the last moment before anything leaves: the job is
 * dispatched here, and a refusal throws, so nothing is sent. The other two never stop the ledger line: it is the record.
 */
export function mirrorRow(entry) {
  const job_id = tracked.get(entry.id);
  if (job_id === undefined) return;
  const authority = createAuthority();
  // Still open at an outside signer (src/signers/sign.js holdOpen): it may yet be signed there, so the job is held and counted,
  // and the end of this process never releases it as "not sent".
  if (typeof entry.signer_state === "string") {
    tracked.delete(entry.id);
    try {
      if (OPEN.includes(authority.get(job_id)?.state)) authority.unknown(job_id, { reason: "asked of an outside signer, with no outcome recorded" });
    } catch {
      /* the next sync finds it */
    }
    return;
  }
  if (entry.status === "signed") {
    const job = authority.get(job_id);
    if (job?.state === "dispatched") return;
    const d = authority.dispatch(job_id);
    if (!d.ok) throw new Refused(d.refusals?.length ? d.refusals : [refusal("job_not_dispatched", `job ${job_id} cannot be sent: ${d.reason}`, job_id)]);
    authority.progress(job_id, { note: `pid ${process.pid}`, provider_ref: entry.tx });
    return;
  }
  try {
    if (entry.status === "confirmed") authority.settle(job_id, { proof: "confirmed", provider_ref: entry.tx });
    else if (entry.status === "failed") {
      const job = authority.get(job_id);
      if (job && OPEN.includes(job.state)) authority.fail(job_id, { proof: job.state === "reserved" ? "not_sent" : "cannot_settle", reason: "released in the ledger" });
    }
  } catch {
    /* syncJobs() reads the ledger line later */
  }
}
