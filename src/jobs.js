// The job of this run: one id for one intended spend. Every spending command has one, from `--job-id` or made here. It goes on the
// ledger row of whatever the command reserves, so the same id is never acted on twice: the same request gives back what is on
// record, another request under that id is refused (job_conflict).
//
// A "request" is the command line, not the price of the moment: the command, its words, and every flag but the ones that only say
// how to answer. Only its digest is stored, and the digest is never part of an output.

import { createHash, randomBytes } from "node:crypto";
import { Refused } from "./errors.js";

/** The commands that have a job id. */
export const JOB_COMMANDS = Object.freeze(["send", "pay", "swap", "bridge", "buy", "checkout", "giftcard buy", "order", "perps open", "perps close", "perps close-all"]);

/** Flags that change how a command answers or is approved, not what it spends. */
const NOT_TERMS = new Set(["json", "approve", "job-id", "dry-run", "wait", "max-price"]); // max-price only narrows one run

/** Letters, digits and . _ : - ; "ledger:" is how the authority names rows it imported. */
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
export const validJobId = (v) => typeof v === "string" && JOB_ID.test(v) && !v.startsWith("ledger:");

export const newJobId = () => `job_${randomBytes(8).toString("hex")}`;

const lower = (v) => (typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) ? v.toLowerCase() : v);

const hashOf = (words, flags, rest = []) => {
  const set = Object.keys(flags)
    .filter((k) => !NOT_TERMS.has(k) && flags[k] !== undefined)
    .sort()
    .map((k) => [k, Array.isArray(flags[k]) ? flags[k].map(lower) : lower(flags[k])]);
  return createHash("sha256").update(JSON.stringify([words.map(lower), set, ...rest])).digest("hex");
};

const NUMBERS = new Set(["amount", "value", "size", "quote-size", "limit", "leverage", "slippage-bps", "min-out"]);
const WORDS = new Set(["chain", "to-chain"]);
/** One spelling for one term: "1.50" and "1.5", "Base" and "base", "usdc" and "USDC", a method left at GET. */
function normal(flags, command) {
  const out = {};
  for (const [k, v] of Object.entries(flags)) {
    if (k === "practice" || v === undefined) continue; // the environment is its own part of the digest, however it was asked for
    let value = v;
    if (typeof v === "string") {
      if (NUMBERS.has(k)) value = /^\d+(\.\d+)?$/.test(v) ? v.replace(/^0+(?=\d)/, "").replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "") : v.toLowerCase();
      else if (WORDS.has(k)) value = v.toLowerCase();
      else if (k === "method") value = v.toUpperCase();
      else if ((k === "asset" || k === "from" || k === "receive" || (k === "to" && command === "swap")) &&/^[A-Za-z][A-Za-z0-9.]{1,11}$/.test(v)) value = v.toUpperCase();
    }
    if (!(k === "method" && value === "GET")) out[k] = value;
  }
  return out;
}

/**
 * The digest of a request: the command, its economic terms in one spelling, the environment and the wallet. `accepts` also lists
 * the forms v0.6.x and earlier wrote (the flags as typed, with and without `--practice`, and no wallet), so their rows still match.
 */
export function requestDigests(words, flags, { environment, wallet }) {
  const digest = hashOf(words, normal(flags, words[0]), [environment, wallet ? [lower(wallet.evm ?? null), wallet.solana ?? null] : null]);
  const { practice: _, ...without } = flags;
  const older = environment === "practice" ? [flags, without, { ...without, practice: true }] : [without];
  return { digest, accepts: [digest, ...older.map((f) => hashOf(words, f))] };
}

let current = null;
const sameJob = (digest) => current.accepts.includes(digest);
let noted = null;
let reserved = false;
const written = new Set(); // ledger row ids this run reserved: a command that makes several reservations is one job

/** Start this run's job. `supplied`: the caller's own id, already validated. Without it an id is made. */
export function startJob({ supplied, digest, accepts = [digest] }) {
  current = Object.freeze({ id: supplied ?? newJobId(), supplied: supplied !== undefined, digest, accepts: Object.freeze([...accepts]) });
  written.clear();
  reserved = false;
  noted = null;
  return current;
}

export const currentJob = () => current;

/** What goes on a ledger reservation. Nothing when no command started a job (a library caller). */
export const jobFields = () => (current ? { job_id: current.id, job_digest: current.digest } : {});

/**
 * The `requestId` a signer is given for a reservation: the job id, so an outside signer can tell a repeat from a new request (the
 * row's own id where a caller has no job). `step` tells apart the several signatures one job needs (approve, swap, reset).
 * @param {object} entry  The reservation row.
 */
export const requestIdFor = (entry, step) => `${entry.job_id ?? entry.id}${step ? `:${step}` : ""}`;

export const noteRow = (id) => void written.add(id);
/** A reservation by this run is on record. */
export const wroteRow = () => written.size > 0;

/** The ledger's decision point was reached: a refusal from here on is already in the shadow log. */
export const noteReserve = () => void (reserved = true);
export const reachedReserve = () => reserved;

/** What a command was about to spend, for the shadow log of a refusal made before the reservation. */
export const noteSpend = (spend) => void (noted = spend);
export const notedSpend = () => noted;

/**
 * Under the ledger's lock: is this id already on record from an earlier run? Two runs with one id that started together meet
 * here, so only one of them reserves.
 */
export function jobRefusals(rows) {
  const prior = current ? rows.filter((r) => r?.job_id === current.id && !written.has(r.id)) : [];
  if (!prior.length) {
    // A run that executes a preview (src/preview.js) reserves nothing before it has compared what it would sign with it.
    const preview = process.env.SATO_AGENT_PREVIEW;
    return preview && process.env.SATO_AGENT_PREVIEW_HELD !== preview
      ? [{ rule: "preview_unknown", limit: null, observed: preview, message: "this run did not compare what it would sign with its preview, so nothing is signed" }]
      : [];
  }
  const same = prior.every((r) => sameJob(r.job_digest));
  return [
    same
      ? { rule: "job_exists", limit: null, observed: current.id, message: `job ${current.id} is already on record with this request; it is not sent again. See: sato-agent job ${current.id}` }
      : { rule: "job_conflict", limit: null, observed: current.id, message: `job ${current.id} is already on record with another request; a different spend needs its own id` },
  ];
}

/**
 * At dispatch of a swap: the minimum in the transaction about to be signed is the one the job was reserved with (its ledger
 * line). Anything else is refused, and nothing is signed for it.
 * @param {object} entry  The reservation row (`min_out_units` on EVM, `min_out` on Solana).
 * @param {bigint|string} units  The minimum the kit computed for the transaction it is about to sign.
 */
export function assertJobMinimum(entry, units) {
  const reservedMin = entry.min_out_units ?? entry.min_out;
  if (reservedMin !== undefined && units !== undefined && String(units) === String(reservedMin)) return;
  throw new Refused([{ rule: "min_received_mismatch", limit: reservedMin ?? null, observed: units === undefined ? null : String(units), message: "the minimum the swap would receive is not the one this job was reserved with, so it is not signed" }]);
}

/** Test-only: forget the run. */
export function resetJob() {
  current = null;
  noted = null;
  reserved = false;
  written.clear();
}
