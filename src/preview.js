// A preview over MCP, kept on disk, and what its execute is held to.
//
// The server (src/mcp/invoke.js) writes `previews/<job_id>.json` when a dry run starts; the dry run adds the terms it showed. The
// execute reads them back and compares them with what it is about to sign, before anything is reserved or signed. A better deal
// passes. A changed payee, a higher price, a lower minimum, another wallet or an expired preview is refused. One file per job id, so
// a restart and a second server on the same folder see the same previews, and no count pushes one out.
//
// The record holds terms only: no key, no header value, no request body and no URL query (those are digests).

import fs from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { Refused } from "./errors.js";
import { HELD_ENV, PREVIEW_ENV } from "./facts.js";
import { localHmac } from "./settings.js";
import { home, isPractice, writePrivate } from "./store.js";
import { activeSealedWallet } from "./wallet-choice.js";

/** How long a preview can be executed. */
export const PREVIEW_TTL_MS = 30 * 60_000;
/** How long an expired one is kept, so that it is refused as expired and its id is not taken for a new one. */
const KEEP_MS = 30 * 24 * 60 * 60_000;

// The environment of the run that executes (or records) a preview (src/facts.js).
export { HELD_ENV, PREVIEW_ENV };

export const digestOf = (value) => createHash("sha256").update(JSON.stringify(value ?? null)).digest("hex");

/**
 * A URL as a record keeps it: its address, without the query (which can carry an API key), as `jobs` shows it (src/cli/jobs.js),
 * and a digest of the whole URL for the comparison.
 */
export function urlTerms(field, url) {
  let shown = null;
  try {
    const u = new URL(url);
    shown = `${u.origin}${u.pathname}`;
  } catch {
    // not a URL: only its digest is kept
  }
  return { [field]: shown, [`${field}_digest`]: digestOf(url) };
}

// A preview's own job id says that a preview made it: the last six digits are a digest of the ten before. It proves nothing and
// protects nothing; it is how an id with no record left is refused instead of being taken for the caller's own new id.
const mark = (head) => createHash("sha256").update(`sato-agent preview:${head}`).digest("hex").slice(0, 6);
export const newPreviewId = () => {
  const head = randomBytes(5).toString("hex");
  return `job_${head}${mark(head)}`;
};
export const isPreviewId = (id) => /^job_[0-9a-f]{16}$/.test(id) && id.slice(14) === mark(id.slice(4, 14));

const dir = () => join(home(), "previews");
// The id is a caller's text (letters, digits, . _ : -), so the file is named by its digest.
const fileOf = (jobId) => join(dir(), `${digestOf(jobId).slice(0, 32)}.json`);
const sealOf = ({ mac: _, ...record }) => localHmac(JSON.stringify(record));

/** The record for this id: null when there is none, `{ unreadable: true }` when what is there is not what the kit wrote. */
export function readPreview(jobId) {
  let text;
  try {
    text = fs.readFileSync(fileOf(jobId), "utf8");
  } catch (err) {
    return err.code === "ENOENT" ? null : { unreadable: true };
  }
  try {
    const record = JSON.parse(text);
    return record.job_id === jobId && record.mac === sealOf(record) ? record : { unreadable: true };
  } catch {
    return { unreadable: true };
  }
}

function save(record) {
  const plain = JSON.parse(JSON.stringify(record, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
  delete plain.mac;
  writePrivate(fileOf(plain.job_id), JSON.stringify({ ...plain, mac: sealOf(plain) }), { atomic: true });
}

/** Records long past their expiry are removed. Nothing is removed for being one of many. */
function prune(now) {
  for (const name of fs.readdirSync(dir())) {
    try {
      const file = join(dir(), name);
      if (now - fs.statSync(file).mtimeMs > PREVIEW_TTL_MS + KEEP_MS) fs.unlinkSync(file);
    } catch {
      // another process removed it first
    }
  }
}

const walletNow = () => {
  const w = activeSealedWallet();
  return w ? { evm: w.evm ?? null, solana: w.solana ?? null } : null;
};
const environmentNow = () => (isPractice() ? "practice" : "real");

/**
 * Start the record of a preview. `terms: true` when the dry run is to add what it showed: until it has, the preview cannot be executed.
 * Returns the time the preview expires.
 */
export function startPreview({ jobId, tool, input, maxPrice, terms }) {
  const now = Date.now();
  fs.mkdirSync(dir(), { recursive: true, mode: 0o700 });
  prune(now);
  const expiresAt = new Date(now + PREVIEW_TTL_MS).toISOString();
  save({ v: 1, job_id: jobId, tool, input, environment: environmentNow(), wallet: walletNow(), max_price: maxPrice ?? null, created_at: new Date(now).toISOString(), expires_at: expiresAt, terms_expected: terms, terms: null });
  return expiresAt;
}

const AGAIN = "Nothing was signed or sent. Preview it again (dry_run true) and execute that job_id.";
const refuse = (rule, message, limit = null, observed = null) => {
  throw new Refused([{ rule, limit, observed, message: `${message} ${AGAIN}` }]);
};

const same = (a) => (typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a) ? a.toLowerCase() : (a ?? null));
const text = (v) => (v === null || v === undefined ? null : typeof v === "string" ? v.slice(0, 120) : JSON.stringify(v).slice(0, 120));
// Whole numbers (base units) are compared whole, others as numbers. An unknown figure is never within a bound.
function beyond(actual, bound, sign) {
  if (/^\d+$/.test(String(actual)) && /^\d+$/.test(String(bound))) return sign * Number(BigInt(actual) - BigInt(bound) > 0n ? 1 : BigInt(actual) === BigInt(bound) ? 0 : -1) > 0;
  const [a, b] = [Number(actual), Number(bound)];
  return !Number.isFinite(a) || !Number.isFinite(b) || sign * (a - b) > 0;
}

const PAYEE_FIELDS = ["to", "pay_to", "recipient", "payees"];
// What only a payment has. A run that pays and signs nothing (`free`: the server no longer asks for payment) has neither, and is a
// better deal than the preview, not another payee.
const PAID_ONLY = ["pay_to", "network"];
// A swap preview kept by a version that did not have this term yet showed no such cost.
const showedNone = (max) => (max?.one_time_cost_lamports === undefined ? {} : { one_time_cost_lamports: "0" });
function compare(shown, actual) {
  for (const [field, was] of Object.entries(shown.eq ?? {})) {
    if (actual.free && PAID_ONLY.includes(field)) continue;
    const is = actual.eq?.[field];
    if (JSON.stringify(same(was)) === JSON.stringify(same(is))) continue;
    if (PAYEE_FIELDS.includes(field)) refuse("payee_changed", `the payee is no longer the one in the preview (${text(was)}).`, text(was), text(is));
    refuse("job_conflict", `what would be signed differs from the preview in ${field}.`, text(was), text(is));
  }
  for (const [field, was] of Object.entries({ ...showedNone(actual.max), ...shown.max })) {
    const is = actual.max?.[field];
    if (was !== null && (is === null || is === undefined || beyond(is, was, 1))) refuse("price_changed", `${field} is now higher than in the preview.`, text(was), text(is));
  }
  for (const [field, was] of Object.entries(shown.min ?? {})) {
    const is = actual.min?.[field];
    if (was !== null && (is === null || is === undefined || beyond(is, was, -1))) refuse("price_bound", `${field} is now lower than in the preview.`, text(was), text(is));
  }
  // One entry per thing acted on (a position being closed): each must be one the preview showed, within its bounds. Fewer is fine.
  for (const [name, item] of Object.entries(actual.items ?? {})) {
    const was = shown.items?.[name];
    if (!was) refuse("job_conflict", `${name} was not in the preview.`, null, name);
    compare(was, item);
  }
}

/** The record this run is executing, checked for everything but its terms. Null when this run executes no preview. */
function executing() {
  const jobId = process.env[PREVIEW_ENV];
  if (!jobId) return null;
  const record = readPreview(jobId);
  if (!record || record.unreadable) refuse("preview_unknown", `there is no preview ${jobId} on record in this folder: it expired and was removed, it was made in another folder or in practice mode, or its file was changed.`, null, jobId);
  if (Date.parse(record.expires_at) <= Date.now()) refuse("preview_expired", `the preview expired at ${record.expires_at}.`, record.expires_at, new Date().toISOString());
  if (record.environment !== environmentNow()) refuse("preview_unknown", `the preview was made in ${record.environment} mode.`, record.environment, environmentNow());
  const wallet = walletNow();
  if (record.wallet && (!wallet || same(wallet.evm) !== same(record.wallet.evm) || wallet.solana !== record.wallet.solana)) {
    refuse("wallet_changed", "the wallet that would sign is not the one the preview was made for.", text(record.wallet.evm), text(wallet?.evm));
  }
  if (record.terms_expected && !record.terms) refuse("preview_unknown", "the preview did not finish, so it has no terms to hold this to.", null, jobId);
  return record;
}

/**
 * Called by every action command once it knows what it would sign, and before anything is reserved or signed.
 * `actual`: `{ eq, max, min, items }`. In a dry run it is what the preview shows, and is kept; in an execute it is compared with
 * what was kept, and refused (Refused) when it is worse. Does nothing in a run that is neither. `actual` may be a function that
 * builds the terms: it is called only when there is a preview to hold them to.
 */
export function holdPreview(terms, { dryRun }) {
  const jobId = process.env[PREVIEW_ENV];
  if (!jobId) return;
  const actual = typeof terms === "function" ? terms() : terms;
  if (dryRun) {
    const record = readPreview(jobId);
    if (record && !record.unreadable) save({ ...record, terms: actual });
    return;
  }
  const record = executing();
  if (record.terms) compare(record.terms, actual);
  process.env[HELD_ENV] = jobId;
}

/** What the preview showed, for a command that can hold what it signs to it (a price bound). Undefined when this run executes none. */
export function shownTerms() {
  const jobId = process.env[PREVIEW_ENV];
  if (!jobId) return undefined;
  const record = readPreview(jobId);
  return record && !record.unreadable ? (record.terms ?? undefined) : undefined;
}
