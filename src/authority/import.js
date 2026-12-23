// The authority's opening state, from what the kit has on disk today. Read-only: nothing here writes the ledger, the seal or the
// policy, and it never seals an older folder.

import fs from "node:fs";
import { validJobId } from "../jobs.js";
import { kindRefusal } from "../modules.js";
import { bridgesEnabled, fold, policyShapeProblems, swapsEnabled } from "../policy.js";
import { lastLedgerRepair, ledgerLines, peekIntegrity } from "../integrity.js";
import { withLandings } from "../landings.js";
import { paths } from "../store.js";
import { DAY_MS, GRANT_SCHEMA, normalizeGrant, SPEND_OPERATIONS } from "./grants.js";
import { chargedMicro, normalizeTerms, termsDigest } from "./jobs.js";

/**
 * The ledger statuses after which nothing is left to find out, per kind. A test holds this to SPEND_STATUS in src/reconcile.js
 * (not imported: that module brings the whole network side with it).
 */
export const FINISHED = Object.freeze({
  send: ["confirmed"],
  checkout: ["confirmed"],
  order: ["confirmed"],
  swap: ["confirmed"],
  bridge: ["sent", "filled", "cancelled"],
  x402: ["confirmed"],
});

/**
 * The grant that says what a policy.json says, at `now`. null when there is no policy, or one the kit would refuse to read.
 * @returns {import("./grants.js").Grant|null}
 */
export function grantFromPolicy(policy, now = Date.now()) {
  if (!policy) return null;
  const one = (p) => {
    if (policyShapeProblems(p).length) return null;
    const off = SPEND_OPERATIONS.filter((op) => kindRefusal(p, op) || (op === "swap" && !swapsEnabled(p)) || (op === "bridge" && !bridgesEnabled(p)));
    return normalizeGrant({
      schema: GRANT_SCHEMA,
      // A policy that never chose its chains allows none (chains_not_set), never the legacy pair.
      chains: Array.isArray(p.chains) ? p.chains : [],
      operations: SPEND_OPERATIONS.filter((op) => !off.includes(op)),
      off,
      assets: null,
      payees: p.allow_recipients ?? null,
      max_usd_per_tx: p.max_usd_per_tx,
      max_usd_per_day: p.max_usd_per_day,
      max_swaps_per_day: Number.isInteger(p.max_trades_per_day) ? p.max_trades_per_day : null,
      max_slippage_bps: Number.isInteger(p.max_slippage_bps) ? p.max_slippage_bps : null,
      unit_caps: p.unit_caps ?? [],
      approval: p.approval,
      purchase_approval: p.purchase_approval,
    });
  };
  const base = one(fold(policy, now));
  if (!base) return null;
  // The raises that still wait carry over with their times.
  const times = [...new Set(Object.values(fold(policy, now).pending ?? {}).map((e) => Date.parse(e?.effective_at)))].filter(Number.isFinite).sort((a, b) => a - b);
  const scheduled = times.map((t) => ({ effective_at: new Date(t).toISOString(), grant: one(fold(policy, t)) })).filter((s) => s.grant);
  return scheduled.length ? { ...base, scheduled } : base;
}

const minReceived = (spend) => {
  const v = spend.min_out_units ?? (spend.chain === "solana" ? spend.min_out : null);
  return spend.kind === "swap" && /^\d+$/.test(v ?? "") ? { min_received_units: String(v) } : {};
};

/** The terms of a ledger reservation line, or of the spend the kit is about to reserve: the same fields. */
export function termsFromSpend(spend) {
  const unpriced = spend.unpriced === true || spend.usd === null || spend.usd === undefined;
  const text = (v) => (typeof v === "string" && v ? v : null);
  const asset = text(spend.asset_address) ?? text(spend.asset) ?? text(spend.asset_in);
  const unit = spend.amount_in_units ?? spend.amount_units;
  const amount_units = typeof unit === "bigint" || /^\d+$/.test(unit ?? "") ? String(unit) : null;
  return normalizeTerms({
    operation: String(spend.kind ?? "unknown"),
    chain: text(spend.chain),
    asset,
    amount_units,
    usd: unpriced ? null : Math.max(0, Number(spend.usd) || 0),
    payee: text(spend.to),
    venue: text(spend.venue),
    // A swap's minimum, in the output token's units: `min_out_units` on an EVM line, `min_out` itself on a Solana line.
    ...minReceived(spend),
    slippage_bps: Number.isFinite(spend.slippage_bps) ? Math.max(0, spend.slippage_bps) : null,
  });
}

/**
 * Jobs for the ledger's reservations (the lines with status "submitted", the same ones the 24-hour total counts).
 * A later line with status "failed" releases one, a finished status settles it at the time it was reserved, and anything else is
 * held: its outcome is not known. Perp orders are in no dollar total and are not imported.
 * @returns {{jobs: import("./jobs.js").Job[], skipped: {perp: number}}}
 */
export function jobsFromRows(rows) {
  const byId = new Map();
  for (const r of rows) {
    if (typeof r?.id !== "string") continue;
    if (!byId.has(r.id)) byId.set(r.id, []);
    byId.get(r.id).push(r);
  }
  const jobs = [];
  let perp = 0;
  for (const [id, lines] of byId) {
    if (lines[0].kind === "perp") {
      perp += 1;
      continue;
    }
    const reservations = lines.filter((l) => l.status === "submitted");
    const statuses = lines.map((l) => l.status).filter((x) => typeof x === "string");
    const failed = statuses.includes("failed");
    reservations.forEach((r, i) => {
      const terms = termsFromSpend(r);
      const last = statuses[statuses.length - 1];
      const state = failed ? "failed" : statuses.some((x) => FINISHED[r.kind]?.includes(x)) ? "settled" : "held";
      const at = Number.isFinite(Date.parse(r.ts)) ? r.ts : new Date(0).toISOString();
      jobs.push({
        job_id: `ledger:${id}${i ? `:${i}` : ""}`,
        owner_scope: "local",
        client: "cli",
        created_at: at,
        terms,
        terms_digest: termsDigest(terms),
        grant_revision: 1,
        state,
        reservation: failed ? null : { usd_micro: chargedMicro(terms), at },
        provider_ref: lines.map((l) => l.tx ?? l.signature).filter((x) => typeof x === "string").pop() ?? null,
        steps: [{ at, state, note: `imported; last ledger status "${last}"` }],
        ...(state === "settled" ? { counted_at: at } : {}),
      });
    });
  }
  return { jobs, skipped: { perp } };
}

/** Does a job with the terms `mine` take at least what `row` takes: dollars, and units of the same token? */
const atLeast = (mine, row) => chargedMicro(mine) >= chargedMicro(row) && (row.amount_units === null || (mine.chain === row.chain && mine.asset === row.asset && BigInt(mine.amount_units ?? -1) >= BigInt(row.amount_units)));

/**
 * The ledger's spends of the last 24 hours, and its unfinished ones of any age, that `held` (the authority's own jobs) does not
 * have: made with the switch off or in shadow mode, or of a kind the authority does not decide. They come in the shape of imported jobs; one with no final ledger
 * line is "held". A released one is not listed. One spend is never listed twice: a job covers the row with its `ledger:<row id>`,
 * or else one row with its job id that takes no more than the job does (a refused job took nothing, so it covers none).
 */
export function missingJobs(held, rows, now = Date.now()) {
  const own = new Map(held.filter((j) => j.owner_scope === "local").map((j) => [j.job_id, j]));
  const jobIdOfRow = new Map(rows.filter((r) => r?.status === "submitted" && typeof r.job_id === "string").map((r) => [r.id, r.job_id]));
  const ledger = jobsFromRows(rows).jobs.map((job) => ({ job, row: job.job_id.split(":")[1] }));
  const used = new Set();
  // A job that was released belongs to the released row of its id, not to a later spend that carries the same id.
  for (const { job, row } of ledger) if (job.state === "failed" && own.get(jobIdOfRow.get(row))?.state === "failed") used.add(jobIdOfRow.get(row));
  const uses = new Map();
  for (const id of jobIdOfRow.values()) uses.set(id, (uses.get(id) ?? 0) + 1);
  const out = [];
  for (const { job, row } of ledger) {
    if (job.state === "failed") continue;
    // A settled one older than 24 hours counts in no total. A held one counts whatever its age, so it is written down.
    const counts = job.state === "held" || now - Date.parse(job.created_at) < DAY_MS;
    // A record that ended as released covers nothing that the ledger now says went through (`holds clear`, then `reconcile` found
    // it did): the same record is written again as settled, at the time of the spend. One record per spend, counted once.
    const cover = (record) => {
      if (record.state !== "failed" || job.state !== "settled" || !counts) return;
      out.push({ ...record, state: "settled", reservation: { usd_micro: chargedMicro(record.terms), at: job.counted_at }, counted_at: job.counted_at, provider_ref: job.provider_ref ?? record.provider_ref, steps: [...record.steps, ...job.steps] });
    };
    if (own.has(job.job_id)) {
      cover(own.get(job.job_id));
      continue;
    }
    const id = jobIdOfRow.get(row);
    const mine = own.get(id);
    if (mine && mine.state !== "refused" && !used.has(id) && atLeast(mine.terms, job.terms)) {
      used.add(id);
      cover(mine);
      continue;
    }
    if (!counts) continue;
    out.push({ ...job, job_id: validJobId(id) && uses.get(id) === 1 && !own.has(id) ? id : job.job_id });
  }
  return out;
}

/**
 * Today's folder as the authority's opening state: `{ grant, jobs, paused_until, frozen, skipped }`. `frozen` lists what stops
 * every spend now (a file that does not match its seal, a ledger line nobody can read).
 */
export function readKitFolder({ now = Date.now() } = {}) {
  const integrity = peekIntegrity({ now });
  const ledger = ledgerLines();
  const pinned = lastLedgerRepair(ledger.rows);
  const bad = [];
  const rows = [];
  ledger.raw.forEach((l, i) => {
    if (!l.trim()) return;
    if (ledger.rows[i]) rows.push(ledger.rows[i]);
    else if (i > pinned) bad.push(i + 1);
  });
  const frozen = [...integrity.problems];
  if (bad.length) frozen.push({ rule: "ledger_unreadable", limit: null, observed: bad, message: `the spend ledger has unreadable line(s) ${bad.join(", ")}` });
  let policy = null;
  try {
    policy = JSON.parse(fs.readFileSync(paths.policy(), "utf8"));
  } catch (err) {
    if (err.code !== "ENOENT") frozen.push({ rule: "policy_unreadable", limit: null, observed: null, message: "the limits file (policy.json) cannot be read" });
  }
  // A spend released and then found to have gone through is imported as what it is, not as failed.
  const landed = withLandings(rows);
  const found = jobsFromRows(landed);
  return { grant: grantFromPolicy(policy, now), ...found, jobs: keepIds(found.jobs, landed), paused_until: integrity.paused ? integrity.paused_until : null, frozen };
}

/**
 * An imported job keeps the job id on its ledger line when that id names one reservation, so `job`, `holds` and `holds clear`
 * know it by the id the caller has. Anything else stays `ledger:<row id>`.
 */
function keepIds(jobs, rows) {
  const idOfRow = new Map(rows.filter((r) => r?.status === "submitted" && validJobId(r.job_id)).map((r) => [`ledger:${r.id}`, r.job_id]));
  const uses = new Map();
  for (const id of idOfRow.values()) uses.set(id, (uses.get(id) ?? 0) + 1);
  return jobs.map((job) => {
    const own = idOfRow.get(job.job_id);
    return uses.get(own) === 1 ? { ...job, job_id: own } : job;
  });
}

