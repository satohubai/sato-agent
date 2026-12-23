// What the journal's lines mean: a pure reducer. `apply(state, event)` is the only place the authority's state changes.
//
//   reserved -> dispatched -> settled | failed | held (the outcome is unknown)
//   refused (nothing was reserved; asking again with the same id and terms is judged anew)

/** States that count against the limits however old they are: the money may still move, or may have moved at an unknown time. */
export const OPEN = Object.freeze(["reserved", "dispatched", "held"]);
export const STATES = Object.freeze([...OPEN, "settled", "failed", "refused"]);

export const emptyState = () => ({ revision: 0, grant: null, stop: null, paused_until: null, imported: null, jobs: {} });

/** A job is one owner's: the same id in another owner's scope is another job. */
export const jobKey = (owner_scope, job_id) => `${owner_scope}\u0000${job_id}`;

const step = (job, at, state, more = {}) => ({ ...job, state, steps: [...job.steps, { at, state, ...more }] });
const put = (state, job) => ({ ...state, jobs: { ...state.jobs, [jobKey(job.owner_scope, job.job_id)]: job } });

export function apply(state, e) {
  const job = e.key === undefined ? null : state.jobs[e.key];
  switch (e.type) {
    case "grant":
      return { ...state, grant: e.grant, revision: e.revision };
    case "stop":
      return { ...state, stop: { since: e.at, by: e.by, reason: e.reason ?? null } };
    case "resume":
      return { ...state, stop: null };
    case "adopted": // a spend the ledger holds and the journal did not (src/authority/import.js, missingJobs)
    case "reserved":
    case "refused":
      return put(state, e.job);
    case "dispatched":
      return put(state, { ...step(job, e.at, "dispatched"), dispatched_at: e.at, provider_ref: e.provider_ref ?? job.provider_ref });
    case "released_at_dispatch":
      return put(state, { ...step(job, e.at, "refused", { rules: e.rules }), reservation: null });
    case "progress":
      return put(state, { ...job, provider_ref: e.provider_ref ?? job.provider_ref, steps: [...job.steps, { at: e.at, state: job.state, note: e.note }] });
    case "unknown":
      return put(state, step(job, e.at, "held", { note: e.reason ?? null }));
    case "settled":
      return put(state, { ...step(job, e.at, "settled", { proof: e.proof ?? null }), counted_at: e.counted_at, provider_ref: e.provider_ref ?? job.provider_ref, receipt: e.receipt ?? null });
    case "failed":
      return put(state, { ...step(job, e.at, "failed", { proof: e.proof, note: e.reason ?? null }), reservation: null });
    case "hold_cleared":
      return put(state, { ...step(job, e.at, "failed", { proof: "owner_cleared", by: e.by, note: e.note }), reservation: null });
    case "imported": {
      let out = { ...state, grant: e.grant, revision: e.revision, paused_until: e.paused_until, imported: { at: e.at, jobs: e.jobs.length, skipped: e.skipped } };
      const jobs = { ...out.jobs };
      for (const j of e.jobs) jobs[jobKey(j.owner_scope, j.job_id)] = j;
      return { ...out, jobs };
    }
    default:
      // A line this version does not know could be a change of the limits or a spend: never skip it.
      throw new Error(`unknown authority journal event "${e.type}"`);
  }
}
