// The record of every spend and every limit change. Spend over the last 24
// hours (rolling) is computed from it, so a restart does not reset the limit.
// A spend with no proven outcome stays in that total whatever its age, until
// it is resolved (unfinishedSpends below is the one definition of "unresolved").
//
// A spend is RESERVED (status "submitted") under the spend lock, before anything
// is signed. After that it only leaves the total if it provably moved no money:
// "failed" is written only when no signed bytes left this process (a refused
// simulation, a payment that could not be created) or when src/reconcile.js finds
// proof that it can never land (a revert in a final block, its nonce used by
// another final transaction, ...). A node's refusal is not proof: the node has the
// signed bytes. Anything signed whose fate is unclear stays counted.
//
// An unreadable line stops all spending until the owner looks: deleting the
// ledger would reset the limits, so it must never be the easy fix. Since v0.6.0
// every line is also chained to the one before it and sealed (src/integrity.js):
// a ledger that is missing, cut short, reordered or edited freezes spending.

import { randomUUID } from "node:crypto";
import { withLock } from "./store.js";
import { evaluate, fold } from "./policy.js";
import { Refused } from "./errors.js";
import { kindRefusal } from "./modules.js";
import { stopRefusals } from "./stop.js";
import { DEFAULT_EVM_CHAIN, explorerTx, getChain, isKnownChain } from "./chains.js";
import { bindChoice, choiceDigest, chosenSigner } from "./wallet-choice.js";
import { appendRow, lastLedgerRepair, ledgerLines, snapshot, withLedgerLock } from "./integrity.js";
import { withLandings } from "./landings.js";

export { withLandings };
import { currentJob, jobFields, jobRefusals, noteReserve, noteRow } from "./jobs.js";
import { appendShadow } from "./authority/shadow-log.js";
import { authorityMode, authorizeSend, mirrorRow, trackSend } from "./authority/send.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export function record(entry) {
  const line = { id: entry.id ?? randomUUID(), ts: new Date().toISOString(), ...entry };
  // SATO_AGENT_AUTHORITY=on: a send's job follows its row, and "signed" is refused here if the authority will not dispatch it.
  if (entry.id !== undefined) {
    try {
      mirrorRow(line);
    } catch (err) {
      // It throws only for a "signed" line, before anything is broadcast: that signature never leaves, so the spend is given back.
      // Written here because a path that records "signed" outside its own try (Solana) would otherwise leave it counted.
      record({ id: entry.id, status: "failed", reason: "the spending authority did not let it be sent" });
      throw err;
    }
  }
  appendRow(line);
  return line;
}

/**
 * A check row without the request's data and headers, which can carry secrets. The ledger keeps which command and link it was for.
 * Older kits wrote them, and a sealed line is never rewritten, so `status` reads its rows through this too.
 */
export function withoutRequestData(row) {
  if (!row.intent || typeof row.intent !== "object") return row;
  const { data: _d, headers: _h, ...intent } = row.intent;
  return { ...row, intent };
}

/** A Sato Hub check that was skipped or could not run before a spend: the owner sees it in `status`. */
export function recordCheckEvent(entry) {
  return record(withoutRequestData({ kind: "check", ...entry }));
}

const noPrev = (r) => (r && typeof r === "object" && Object.hasOwn(r, "prev") ? (({ prev: _p, ...rest }) => rest)(r) : r);

/** The ledger's rows (without the chain's `prev` field, which only src/integrity.js reads), plus the numbers of unreadable lines. */
export function read() {
  return rowsOf(ledgerLines());
}

/** read() over the very lines integrity.js checked: rows of the lines that parse, and the 1-based numbers of the others. */
function rowsOf(s) {
  const rows = [];
  const bad = [];
  // A line that cannot be read but is pinned under a repair of the ledger is covered by that repair (and its pause): it no longer stops spending.
  const pinned = lastLedgerRepair(s.rows);
  s.raw.forEach((l, i) => {
    if (!l.trim()) return;
    if (s.rows[i]) rows.push(noPrev(s.rows[i]));
    else if (i > pinned) bad.push(i + 1);
  });
  return { rows: withLandings(rows), bad };
}

/**
 * What `holds clear` released and nothing has proven either way since, as it stood before the release (the shape of
 * unfinishedSpends). It counts in no total; `reconcile` goes on looking it up.
 */
export function releasedSpends(ledger = read()) {
  const released = new Set(ledger.rows.filter((r) => r?.released_with === "holds clear").map((r) => r.id));
  if (!released.size) return [];
  const provenDead = new Set(ledger.rows.filter((r) => r?.status === "failed" && r.reconciled === true).map((r) => r.id));
  return unfinishedSpends({ rows: ledger.rows.filter((r) => released.has(r?.id) && !provenDead.has(r.id) && r.released_with !== "holds clear") });
}

export function entries() {
  return read().rows;
}

/**
 * USD the 24-hour limit counts at `now`: what was reserved in the last 24 hours and every unfinished spend whatever its age, minus
 * spends that provably never went out or that the owner released. `frozen` lists what stops every spend (a ledger, policy or wallet
 * that does not match its seal): evaluate() refuses on it. `recent` and `recent_swaps` are the counted spends of the last 24 hours,
 * oldest first (in micro-dollars, and one a swap), from which evaluate() says when room frees up; an unfinished one is left out, since
 * it counts until its outcome is known. `unpriced_spends` is how many of the counted spends have no known dollar value: they add $0 to
 * `usd`, so whoever shows the total says how many are missing from it. No limit compares it.
 */
export function spentLast24h(now = Date.now(), ledger) {
  // One read: the totals come from the same lines the seal check looked at (unless the caller hands its own rows).
  const s = snapshot();
  return totals(ledger ?? rowsOf(s), now, s);
}

/**
 * The reservations the limits count at `now`: every unfinished one, however old, and the others of the last 24 hours. One that
 * provably moved no money, or that the owner released, has a `failed` line and is in neither.
 */
function liveRows(rows, now) {
  const failed = new Set(rows.filter((e) => e.status === "failed").map((e) => e.id));
  const open = new Set(unfinishedSpends({ rows }).map((o) => o.id));
  return rows.filter((e) => e.status === "submitted" && !failed.has(e.id) && (open.has(e.id) || now - Date.parse(e.ts) < DAY_MS));
}

// Summed in whole micro-dollars (USDC's 6 decimals), so ten $0.001 spends are exactly $0.01.
const usdOfRows = (rows) => rows.reduce((sum, e) => sum + Math.round((Number(e.usd) || 0) * 1e6), 0) / 1e6;

/** The dollars the 24-hour limit counts in `rows`, without reading anything else (spentLast24h also checks, and may seal, the folder). */
export const spentUsdIn = (rows, now = Date.now()) => usdOfRows(liveRows(rows, now));

const unpricedOf = (live) => live.filter((e) => e.unpriced === true).length;

/** How many of them have no known dollar value, and so add nothing to those dollars. */
export const unpricedIn = (rows, now = Date.now()) => unpricedOf(liveRows(rows, now));

/** What a line that shows the total says of them. */
export const notCounted = (n) => `(plus ${n} with no known price, not counted)`;

function totals(ledger, now, s) {
  const live = liveRows(ledger.rows, now);
  const usd = usdOfRows(live);
  // Swaps reserved in the window, and unfinished ones (same rule: a swap that provably never went out drops out).
  const swaps = live.filter((e) => e.kind === "swap").length;
  // The part of the two that is older than 24 hours: in the total only because its outcome is not known.
  const older = live.filter((e) => !(now - Date.parse(e.ts) < DAY_MS));
  const open = new Set(unfinishedSpends(ledger).map((o) => o.id));
  const done = live.filter((e) => !open.has(e.id)).map((e) => ({ at: Date.parse(e.ts), amount: Math.round((Number(e.usd) || 0) * 1e6), swap: e.kind === "swap" })).sort((a, b) => a.at - b.at);
  return {
    usd,
    unpriced_spends: unpricedOf(live),
    swaps,
    older_unfinished_usd: usdOfRows(older),
    older_unfinished_swaps: older.filter((e) => e.kind === "swap").length,
    recent: done.map(({ at, amount }) => ({ at, amount })),
    recent_swaps: done.filter((e) => e.swap).map(({ at }) => ({ at, amount: 1 })),
    unreadable: ledger.bad,
    frozen: s.problems,
  };
}

/**
 * Check a spend against the limits and reserve it, atomically across every
 * process on this machine. Throws Refused (nothing reserved) when the limits say no.
 * `also(ledger)` gives more refusals, from the very lines this decision rests on (src/x402.js: an earlier payment for the same request).
 */
export async function reserve(policy, spend, also = null) {
  let seen = null; // what the decision below read, kept for shadow mode only (src/authority/shadow.js)
  // Which wallet pays. A wallet other than the kit's own is asked what it can do BEFORE anything is reserved; a changed choice
  // file refuses every spend. The limits and this ledger stay the folder's own, whichever wallet signs.
  const family = isKnownChain(spend.chain) && getChain(spend.chain).kind !== "evm" ? "svm" : "evm";
  const chosenAs = choiceDigest();
  const choice = chosenSigner(family);
  if (choice.problem) throw new Refused([{ rule: "wallet_choice_changed", limit: null, observed: null, message: choice.problem }]);
  const signsOutside = choice.id === "local" ? null : await (await import("./signers/sign.js")).walletGate(spend);
  const judged = withLock(async () =>
    withLedgerLock(() => {
      // Everything the decision rests on is read once, under the ledger lock, and checked against the seal: the 24-hour total and
      // the owner's policy.json as it is on disk. The spend must fit BOTH that policy and the one the caller planned with, so a file
      // swapped between a command's first read and this moment changes nothing.
      const now = Date.now();
      const s = snapshot();
      const ledger = rowsOf(s);
      const spent = totals(ledger, now, s);
      let onDisk = null;
      try {
        onDisk = s.policyText === null ? null : fold(JSON.parse(s.policyText));
      } catch {
        throw new Refused([{ rule: "policy_unreadable", limit: null, observed: null, message: "the limits file (policy.json) cannot be read; nothing is spent until the owner looks" }]);
      }
      const refusals = [...stopRefusals(), ...evaluate(policy, spend, spent)];
      if (s.policyText !== null || policy) for (const r of evaluate(onDisk, spend, spent)) if (!refusals.some((x) => x.rule === r.rule)) refusals.push(r);
      // The module this kind of spend belongs to, in both policies again: a choice narrowed since the command started counts.
      const outside = kindRefusal(onDisk, spend.kind) ?? kindRefusal(policy, spend.kind);
      if (outside) refusals.push(outside);
      const repeated = [...jobRefusals(ledger.rows), ...(also ? also(ledger) : [])];
      noteReserve();
      const mode = authorityMode();
      const decides = mode === "on" && spend.kind === "send";
      if (mode !== "off" && !decides) seen = { spend, policy, policyText: s.policyText, rows: ledger.rows, bad: ledger.bad, problems: s.problems, refusals: [...refusals], repeated, now };
      refusals.push(...repeated);
      // The stricter answer wins: a refusal of either one refuses, and the job is reserved only when both allow.
      const theirs = decides ? authorizeSend({ spend, policyText: s.policyText, ledgerRefusals: refusals, rows: ledger.rows, now }) : null;
      for (const r of theirs?.refusals ?? []) if (!refusals.some((x) => x.rule === r.rule)) refusals.push(r);
      if (refusals.length) throw new Refused(refusals);
      // A library caller has no job of its own: its row carries the authority's job id, so the two stay one job.
      // Every row says which signer and which address spent.
      const ownAddress = family === "svm" ? s.wallet?.solana : s.wallet?.evm;
      const by = signsOutside ?? { signer: "local", ...(ownAddress ? { signer_address: ownAddress } : {}) };
      const row = record({ status: "submitted", ...spend, ...by, ...(theirs ? { job_id: theirs.job_id } : {}), ...jobFields() });
      noteRow(row.id);
      bindChoice(row.job_id ?? row.id, chosenAs, by);
      if (theirs) trackSend(row.id, theirs.job_id);
      return row;
    }),
  );
  try {
    return await judged;
  } finally {
    // Shadow mode: after the decision, outside its locks. Nothing here changes what was decided, and no fault here reaches it.
    if (seen) {
      try {
        const { shadowReserve } = await import("./authority/shadow.js");
        shadowReserve({ ...seen, stopped: seen.refusals.some((r) => r.rule === "kit_stopped") });
      } catch {
        /* the spend goes exactly as the ledger said */
      }
    }
  }
}

/** Kinds that move value: shown in `status`, `history` and `proof`. "order" and "checkout" are purchases; "bridge" moves the agent's own funds to its other chain (it shares the 24-hour limit). */
export const VALUE_KINDS = ["send", "x402", "swap", "bridge", "order", "checkout"];
const SPEND_KINDS = [...VALUE_KINDS, "register", "register_sent", "register_uri", "set_agent_wallet"];

/** Digests with this agent's own secret, by which the kit knows a paid request again (src/x402-unfinished.js), and the id of that secret: never part of an output. */
const DIGEST_FIELDS = ["request_hmac", "headers_hmac", "payment_hmac", "key_hmac"];
export const withoutDigests = (row) => Object.fromEntries(Object.entries(row).filter(([k]) => !DIGEST_FIELDS.includes(k) && k !== "job_digest"));

/**
 * One row per action (its ledger lines share an id; later lines update it),
 * oldest first. Every row that reached a chain carries its tx and explorer link,
 * so the owner (or anyone they show) can check it onchain.
 */
export function actions(ledger = read()) {
  const byId = new Map();
  for (const e of ledger.rows) {
    if (!SPEND_KINDS.includes(e.kind) && !(e.id && byId.has(e.id))) continue;
    const prev = byId.get(e.id) ?? {};
    byId.set(e.id, { ...prev, ...Object.fromEntries(Object.entries(e).filter(([, v]) => v !== null && v !== undefined)), first_ts: prev.first_ts ?? e.ts });
  }
  // A row for a token with no price keeps its `usd: null` (the merge above drops nulls): "unknown", not "left out".
  return [...byId.values()].map(({ job_digest: _j, ...a }) => ({ ...(a.kind === "x402" ? withoutDigests(a) : a),...(a.unpriced === true ? { usd: null } : {}), explorer: explorerFor(a) }));
}

export function explorerFor(a) {
  const tx = Array.isArray(a.tx) ? a.tx[0] : a.tx;
  if (!tx || typeof tx !== "string") return null;
  // A row with no (or an unknown) chain is read as the EVM chain every v0.1 row was on.
  return explorerTx(isKnownChain(a.chain) ? a.chain : DEFAULT_EVM_CHAIN, tx);
}

/** Take a reservation back out. Only when no signed bytes left this process, or with proof from src/reconcile.js. */
export function release(entry, reason, extra = {}) {
  return record({ id: entry.id, status: "failed", reason, ...extra });
}

// ---------------------------------------------------------------- perps (Hyperliquid)
//
// A perp order is NOT a spend: nothing leaves the wallet, the margin stays in the Hyperliquid account. So its lines have
// kind "perp" and never the status "submitted", and they never count toward max_usd_per_tx / max_usd_per_day. What they
// count toward is the owner's perps limits: the notional OPENED in the rolling 24 hours and the number of opening orders.
//
// One order = one id, several lines (later lines update it):
//   reserved   before anything is signed: the market, side, size, limit price, leverage, the notional the caps were checked
//              against, the client order id (cloid), the builder and its fee rate (tenths of a bp), Sato Hub's route id;
//   signed     just before the order is sent (its nonce and expiresAfter);
//   then ONE outcome: filled / partially_filled / resting / rejected / canceled / never_placed (the venue never had it and its
//              expiresAfter has passed, so it never can), with the venue's oid, the filled size and the notional actually
//              opened; or `pending` (the outcome is unknown: it stays counted and is checked with orderStatus by cloid, never
//              retried); or `released` (nothing was sent, e.g. the leverage update was refused).
// A reserved, signed or pending line with no outcome after it is unresolved: the next perps command checks it first.

export const PERP_KIND = "perp";
/** The statuses that leave an order's fate unknown: it stays counted, and opening waits until orderStatus says what happened. */
export const PERP_UNRESOLVED = Object.freeze(["reserved", "signed", "pending"]);
/** Outcomes after which nothing more happens to the order. */
export const PERP_OUTCOMES = Object.freeze(["filled", "partially_filled", "resting", "rejected", "canceled", "never_placed", "released"]);

// ---------------------------------------------------------------- unfinished spends (the one definition: the limits, status,
// reconcile, holds and overview all use it)

const statuses = (finished, unfinished) => Object.freeze({ finished: Object.freeze(finished), unfinished: Object.freeze(unfinished) });

/**
 * For each kind of spend: the ledger statuses after which nothing is left to find out, and those that leave the outcome open.
 * `failed` is the one status that takes a spend back out of the 24-hour total at once; an unfinished one stays in it whatever its
 * age. A status in neither list is unfinished, and is never settled by `reconcile`. For a bridge this is its SOURCE leg only (the
 * money leaving this wallet); bridgeFacts() in src/bridge/run.js has the other legs. A gift card's delivery rows and the gas-only
 * register rows are not spends and are not here: the one of them that is looked up, a registration file, has its own table in
 * src/reconcile.js.
 */
export const SPEND_STATUS = Object.freeze({
  send: statuses(["confirmed", "failed"], ["submitted", "signed"]),
  checkout: statuses(["confirmed", "failed"], ["submitted", "signed"]),
  order: statuses(["confirmed", "failed"], ["submitted", "signed"]),
  swap: statuses(["confirmed", "failed"], ["submitted", "approval_signed", "approved", "signed"]),
  bridge: statuses(["sent", "filled", "cancelled", "failed"], ["submitted", "approval_signed", "approved", "signed", "pending"]),
  x402: statuses(["confirmed", "failed"], ["submitted", "signed", "signed_unsettled", "signed_unconfirmed", "signed_not_sent"]),
  [PERP_KIND]: statuses([...PERP_OUTCOMES], [...PERP_UNRESOLVED]),
});

/**
 * Every spend whose outcome is open, oldest first: { id, kind, status, chain, usd, unpriced, first_ts, lines, row }. `lines` are its own
 * ledger lines in order, `row` those lines merged.
 */
export const unfinishedSpends = (ledger = read()) => openRows(ledger, (r) => r.status === "submitted" && VALUE_KINDS.includes(r.kind));

/** The rows whose first line `starts` accepts and whose outcome is open. `statusOf(kind)` gives that kind's entry of the table. */
export function openRows(ledger, starts, statusOf = (kind) => SPEND_STATUS[kind]) {
  const byId = new Map();
  for (const r of ledger.rows) {
    if (typeof r?.id !== "string") continue;
    if (byId.has(r.id)) byId.get(r.id).push(r);
    else if (starts(r)) byId.set(r.id, [r]);
  }
  const out = [];
  for (const [id, lines] of byId) {
    if (lines.some((l) => l.status === "failed")) continue; // already out of the total
    const merged = Object.assign({}, ...lines.map((l) => Object.fromEntries(Object.entries(l).filter(([, v]) => v !== null && v !== undefined))));
    const { kind } = lines[0];
    if (statusOf(kind).finished.includes(merged.status)) continue;
    const unpriced = lines[0].unpriced === true;
    out.push({ id, kind, status: merged.status, chain: merged.chain ?? null, usd: unpriced ? null : Number(lines[0].usd) || 0, unpriced, first_ts: lines[0].ts, lines, row: merged });
  }
  return out;
}

/** One perps line (kind "perp"). */
export function recordPerp(entry) {
  // A new order (not a later line of one): the job id is checked and recorded here, as reserve() does for spends.
  if (entry.status !== "reserved") return record({ ...entry, kind: PERP_KIND });
  const prior = currentJob() ? jobRefusals(read().rows) : [];
  if (prior.length) throw new Refused(prior);
  const row = record({ ...entry, ...jobFields(), kind: PERP_KIND });
  noteRow(row.id);
  // The authority has no rule for perps yet: the shadow log says the order was not compared.
  if (authorityMode() !== "off" && entry.reduce_only !== true) appendShadow({ ts: row.ts, point: "perp", chain: null, usd: entry.notional_usd ?? null, old_decision: "allow", old_rules: [], new_decision: null, new_rules: [], agree: null });
  return row;
}

/** Every perp order in the ledger, one merged object per id (later lines override), oldest first, with the first line's time. */
export function perpOrders(ledger = read()) {
  const byId = new Map();
  for (const r of ledger.rows) {
    if (r?.kind !== PERP_KIND || typeof r.id !== "string") continue;
    const prev = byId.get(r.id);
    if (!prev && r.status !== "reserved") continue; // an update with no reservation before it is not an order of this kit
    byId.set(r.id, { ...(prev ?? {}), ...Object.fromEntries(Object.entries(r).filter(([, v]) => v !== null && v !== undefined)), reserved_at: prev?.reserved_at ?? r.ts });
  }
  return [...byId.values()];
}

/**
 * The perps totals the owner's limits are checked against, from the ledger as integrity.js checked it:
 *   opened_notional_usd  notional of OPENING orders reserved in the last 24 hours: the notional actually opened once the
 *                        outcome is known (0 for an order the venue rejected or never had), the reserved notional while it is
 *                        not; an unresolved order counts whatever its age, until it is known;
 *   orders               opening orders reserved in the last 24 hours, except ones released before anything was sent;
 *   pending              every unresolved order (opening or closing);
 * plus `unreadable` and `frozen`, as spentLast24h gives them. Reduce-only (closing) orders never count.
 * With `network` ("testnet" | "mainnet"), only that network's orders count (an order with no network recorded counts for
 * every network: the stricter reading). Testnet notional never uses up mainnet limits, and the other way round.
 */
export function perpTotals(now = Date.now(), ledger, network = null) {
  const s = snapshot();
  const L = ledger ?? rowsOf(s);
  let micro = 0;
  let orders = 0;
  const pending = [];
  for (const o of perpOrders(L)) {
    if (network !== null && typeof o.network === "string" && o.network !== network) continue;
    const unresolved = PERP_UNRESOLVED.includes(o.status);
    if (unresolved) pending.push(o);
    if (o.reduce_only === true) continue;
    const recent = now - Date.parse(o.reserved_at) < DAY_MS;
    if (!recent && !unresolved) continue;
    if (o.status === "released") continue;
    if (recent) orders += 1;
    const n = unresolved || typeof o.opened_notional_usd !== "number" ? Number(o.notional_usd) : o.opened_notional_usd;
    micro += Math.round((Number.isFinite(n) && n > 0 ? n : 0) * 1e6);
  }
  return { opened_notional_usd: micro / 1e6, orders, pending, unreadable: L.bad, frozen: s.problems };
}
