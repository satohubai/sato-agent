// The spending authority: the one place that says yes or no to a spend and writes down what became of it. Every client (the CLI,
// an MCP server, a library) asks here, and every change goes through one writer: a file lock, then the journal (./journal.js).
//
// Order a client keeps, always:
//   1. reserve()   the job record is on disk before anything else happens
//   2. dispatch()  before the first signature or provider call; only the one caller it answers `ok` may go on
//   3. settle() | fail() | unknown()
//
// NOT YET IN CHARGE: no spend path of the kit uses this to decide. src/authority/shadow.js compares it with today's ledger.

import { RUNS_WHILE_STOPPED } from "../commands.js";
import { readStop } from "../stop.js";
import { checkAgainstGrant } from "./check.js";
import { effectiveGrant, exposure, normalizeGrant, SPEND_OPERATIONS } from "./grants.js";
import { missingJobs, readKitFolder } from "./import.js";
import { append, load } from "./journal.js";
import { chargedMicro, CLIENTS, newJob, normalizeTerms, termsDigest } from "./jobs.js";
import { withAuthorityLock } from "./lock.js";
import { jobKey, OPEN } from "./state.js";

export { checkAgainstGrant } from "./check.js";
export { effectiveGrant, exposure, normalizeGrant } from "./grants.js";
export { grantFromPolicy, jobsFromRows, readKitFolder, termsFromSpend } from "./import.js";
export { normalizeTerms, termsDigest } from "./jobs.js";
export { AuthorityDamaged } from "./journal.js";

/** Why a job can be released: nothing was sent, or there is proof that what was sent can never move money. */
export const PROOFS = Object.freeze(["not_sent", "cannot_settle"]);

const ownerOnly = (by) => {
  if (by !== "owner") throw new TypeError('only the owner does this: by: "owner"');
};

/**
 * @param {object} [options]
 * @param {() => number} [options.now]            The clock (tests).
 * @param {() => boolean} [options.kitStopped]    Is the kit's own stop on? Default: `sato-agent stop` (src/stop.js).
 * @param {string[]} [options.riskReducing]       Exits that go on while stopped. Default: the commands the kit lets through today.
 */
export function createAuthority({ now = () => Date.now(), kitStopped = () => readStop().stopped, riskReducing = RUNS_WHILE_STOPPED } = {}) {
  const locked = (fn) => withAuthorityLock(() => fn(load(), now()));
  const at = (t) => new Date(t).toISOString();

  const context = (state, t, except) => ({
    now: t,
    jobs: Object.entries(state.jobs)
      .filter(([key]) => key !== except)
      .map(([, job]) => job),
    stopped: state.stop !== null || kitStopped(),
    riskReducing,
    paused_until: state.paused_until,
  });

  /** The job `job_id`, or an answer that says it is not in a state the change can start from. */
  function change(job_id, owner_scope, from, event) {
    return locked((l, t) => {
      const key = jobKey(owner_scope, job_id);
      const job = l.state.jobs[key];
      if (!job) return { ok: false, reason: "no_such_job", job: null };
      if (!from.includes(job.state)) return { ok: false, reason: `the job is ${job.state}`, job };
      const e = event(job, t, l);
      if (e.refused) return { ok: false, reason: e.refused, job };
      const next = append(l, { at: at(t), key, ...e });
      return { ok: true, job: next.state.jobs[key] };
    });
  }

  return {
    /** The owner's grant. Returns its revision; jobs record the revision they were allowed under. */
    setGrant(grant, { by } = {}) {
      ownerOnly(by);
      const g = normalizeGrant(grant);
      return locked((l, t) => append(l, { type: "grant", at: at(t), by, grant: g, revision: l.state.revision + 1 }).state.revision);
    },

    /**
     * Ask for a job. `decision`:
     *   "allow"    reserved now; go on with dispatch()
     *   "existing" this id with these terms is already on record: `job.state` and `job.receipt` say where it stands
     *   "conflict" this id is on record with other terms; nothing changed
     *   "refuse"   outside the grant; `refusals` says why
     * `owner_approval` repeats the owner's own "ask me" choice for this kind of spend; the authority adds no question of its own.
     */
    reserve({ job_id, owner_scope = "local", client, terms, exception }) {
      if (!CLIENTS.includes(client)) throw new TypeError(`client must be one of ${CLIENTS.join(", ")}`);
      const plain = (v) => typeof v === "string" && v.length > 0 && v.length <= 200 && !v.includes("\u0000");
      if (job_id !== undefined && !plain(job_id)) throw new TypeError("job_id must be text of at most 200 characters");
      if (!plain(owner_scope)) throw new TypeError("owner_scope must be text of at most 200 characters");
      const wanted = normalizeTerms(terms);
      return locked((l, t) => {
        const g = effectiveGrant(l.state.grant, t);
        const owner_approval = Boolean(g) && (wanted.operation === "order" || wanted.operation === "checkout" ? g.purchase_approval : g.approval) === "ask";
        const key = job_id === undefined ? undefined : jobKey(owner_scope, job_id);
        const old = key === undefined ? undefined : l.state.jobs[key];
        if (old) {
          if (old.terms_digest !== termsDigest(wanted)) return { decision: "conflict", job: old, refusals: [{ rule: "job_conflict", limit: old.terms_digest, observed: termsDigest(wanted), message: "this job id is already on record with other terms; a different spend needs its own id" }], owner_approval };
          // A refused job never had an effect, so it is judged again (the owner may have widened the grant). Nothing else is.
          if (old.state !== "refused") return { decision: "existing", job: old, refusals: [], owner_approval };
        }
        const refusals = checkAgainstGrant(l.state.grant, wanted, { ...context(l.state, t, key), exception });
        const exit = riskReducing.includes(wanted.operation) && !SPEND_OPERATIONS.includes(wanted.operation);
        const job = newJob({ job_id, owner_scope, client, terms: wanted, revision: l.state.revision, now: t, state: refusals.length ? "refused" : "reserved", usd_micro: exit ? 0 : chargedMicro(wanted), rules: refusals.length ? refusals.map((r) => r.rule) : null, exception });
        const k = jobKey(owner_scope, job.job_id);
        const next = append(l, { type: refusals.length ? "refused" : "reserved", at: at(t), key: k, job });
        return { decision: refusals.length ? "refuse" : "allow", job: next.state.jobs[k], refusals, owner_approval };
      });
    },

    /**
     * The last check, then the mark that something is about to leave: call it right before the first signature or provider call.
     * It answers `ok` once for a job, so of two clients holding the same job only one acts. A stop, an ended grant or a job
     * changed since it was reserved releases the reservation here. `terms`, when given, must be the reserved ones.
     */
    dispatch(job_id, { owner_scope = "local", terms, provider_ref } = {}) {
      return locked((l, t) => {
        const key = jobKey(owner_scope, job_id);
        const job = l.state.jobs[key];
        if (!job) return { ok: false, reason: "no_such_job", job: null };
        if (job.state !== "reserved") return { ok: false, reason: `the job is ${job.state}`, job };
        if (terms !== undefined && termsDigest(normalizeTerms(terms)) !== job.terms_digest) return { ok: false, reason: "job_conflict", job };
        const refusals = checkAgainstGrant(l.state.grant, job.terms, { ...context(l.state, t, key), exception: job.exception });
        if (refusals.length) {
          const next = append(l, { type: "released_at_dispatch", at: at(t), key, rules: refusals.map((r) => r.rule) });
          return { ok: false, reason: "refused", refusals, job: next.state.jobs[key] };
        }
        const next = append(l, { type: "dispatched", at: at(t), key, ...(provider_ref ? { provider_ref } : {}) });
        return { ok: true, job: next.state.jobs[key] };
      });
    },

    /** One step of a job that is under way (an approval signed, an order placed): the note and the provider's reference. */
    progress(job_id, { owner_scope = "local", note, provider_ref } = {}) {
      return change(job_id, owner_scope, ["dispatched", "held"], () => ({ type: "progress", note: note ?? null, ...(provider_ref ? { provider_ref } : {}) }));
    },

    /**
     * Proven settled. It is counted once, at the time it happened (`settled_at`, never before it was reserved or after now).
     * Without a time: the time it was sent, or for a held job now, which counts it longer rather than shorter.
     */
    settle(job_id, { owner_scope = "local", settled_at, proof, provider_ref, receipt } = {}) {
      return change(job_id, owner_scope, ["dispatched", "held"], (job, t) => {
        const given = settled_at === undefined ? (job.state === "held" ? t : Date.parse(job.dispatched_at ?? job.created_at)) : Date.parse(settled_at);
        if (!Number.isFinite(given)) return { refused: "settled_at must be an ISO time" };
        return { type: "settled", counted_at: at(Math.min(t, Math.max(Date.parse(job.created_at), given))), proof: proof ?? null, receipt: receipt ?? null, ...(provider_ref ? { provider_ref } : {}) };
      });
    },

    /**
     * Release a job that provably moved no money and never will. proof "not_sent": only before dispatch. proof "cannot_settle":
     * what left can never execute. A timeout, an error or a node's refusal is not proof: use unknown().
     */
    fail(job_id, { owner_scope = "local", proof, reason } = {}) {
      if (!PROOFS.includes(proof)) throw new TypeError(`fail() needs proof: ${PROOFS.join(" or ")}`);
      return change(job_id, owner_scope, proof === "not_sent" ? ["reserved"] : ["dispatched", "held"], () => ({ type: "failed", proof, reason: reason ?? null }));
    },

    /** The outcome is not known. The job is held: it counts, past 24 hours, until settle(), fail() or clearHold(). */
    unknown(job_id, { owner_scope = "local", reason } = {}) {
      return change(job_id, owner_scope, ["reserved", "dispatched", "held"], () => ({ type: "unknown", reason: reason ?? null }));
    },

    /** The owner says to stop counting an unresolved job. Written down with their note; the job ends as failed. */
    clearHold(job_id, { owner_scope = "local", by, note } = {}) {
      ownerOnly(by);
      if (typeof note !== "string" || !note.trim()) throw new TypeError("clearHold needs a note that says why");
      return change(job_id, owner_scope, OPEN, () => ({ type: "hold_cleared", by, note }));
    },

    /** Refuse all new work, at once, for every client. Exits (`riskReducing`) go on. */
    stop({ by = "agent", reason } = {}) {
      return locked((l, t) => (l.state.stop ? l.state.stop : append(l, { type: "stop", at: at(t), by, reason: reason ?? null }).state.stop));
    },

    /** End this authority's stop. The kit's own stop (`sato-agent stop`) is ended only by `sato-agent resume`. */
    resume({ by } = {}) {
      ownerOnly(by);
      return locked((l, t) => void (l.state.stop && append(l, { type: "resume", at: at(t), by })));
    },

    /**
     * Once, into an empty authority: the limits, the waiting raises, the history, the open spends and the pause of the kit
     * folder. The folder's own files are only read. Refused while the folder is frozen.
     */
    importFromLedger() {
      const t0 = now();
      const folder = readKitFolder({ now: t0 });
      if (folder.frozen.length) return { ok: false, reason: "frozen", problems: folder.frozen };
      return locked((l, t) => {
        if (l.seq !== 0) return { ok: false, reason: "not_empty" };
        append(l, { type: "imported", at: at(t), grant: folder.grant, revision: 1, jobs: folder.jobs, paused_until: folder.paused_until, skipped: folder.skipped });
        return { ok: true, jobs: folder.jobs.length, skipped: folder.skipped };
      });
    },

    /**
     * Write down the ledger's spends of the last 24 hours that this record does not have (see missingJobs), so every total taken
     * from it counts them. Only adds; does nothing before the history was imported.
     */
    adopt(rows) {
      return locked((l, t) => {
        if (!l.state.imported) return 0;
        const jobs = missingJobs(Object.values(l.state.jobs), rows, t);
        let next = l;
        for (const job of jobs) next = append(next, { type: "adopted", at: at(t), key: jobKey(job.owner_scope, job.job_id), job });
        return jobs.length;
      });
    },

    get(job_id, { owner_scope = "local" } = {}) {
      return locked((l) => l.state.jobs[jobKey(owner_scope, job_id)] ?? null);
    },
    jobs: () => locked((l) => Object.values(l.state.jobs)),
    state: () => locked((l) => l.state),
    /** What is taken of the last 24 hours, and what is left of the dollar limit (null: no limit, or no grant). */
    spent() {
      return locked((l, t) => {
        const e = exposure(Object.values(l.state.jobs), t);
        const cap = effectiveGrant(l.state.grant, t)?.max_usd_per_day ?? null;
        return { ...e, usd: e.usd_micro / 1e6, held_usd: e.held_micro / 1e6, remaining_usd: cap === null ? null : Math.max(0, Math.floor(cap * 1e6 + 1e-7) - e.usd_micro) / 1e6 };
      });
    },
  };
}
