// `job`, `jobs`, `holds`, `holds clear` and `authority shadow-report`. The first three read the ledger and, where it exists, the
// spending authority's record, shown as it stands against the ledger; they write nothing (they are also tools of the MCP server).
// Nothing here signs or sends.

import fs from "node:fs";
import { authorityMode, peekJobs, syncJobs } from "../authority/send.js";
import { createAuthority } from "../authority/index.js";
import { baseFile, journalFile } from "../authority/journal.js";
import { jobsFromRows, readKitFolder } from "../authority/import.js";
import { shadowReport, trimShadow } from "../authority/shadow-log.js";
import { OPEN } from "../authority/state.js";
import { PlainError, Refused, UsageError } from "../errors.js";
import { dec } from "../exchange/amounts.js";
import { CLOSED, ordersFrom, readExchangeLedger } from "../exchange/ledger.js";
import { orderView } from "./exchange.js";
import { actions, PERP_OUTCOMES, perpOrders, read, unfinishedSpends } from "../ledger.js";
import { releaseUnfinished, signerPending } from "../reconcile.js";
import { clean } from "../text.js";
import { collectable, redeemableUntil } from "../x402-unfinished.js";
import { flags, out } from "./io.js";
import { authorizeOwner } from "./sign.js";

const ENDED = ["settled", "failed", "refused"];
const NOT_PROOF = "Clearing a hold does not prove the spend failed: it only stops the kit from counting it against the limits. If it can still go through, it can take your money on top of what you then spend in the room this frees, so check the transaction yourself.";
const STILL_REDEEMABLE = "payment_still_redeemable";

/** The authority's jobs, when it has a record: reading a job never creates or changes one. */
const authorityJobs = (rows) => (fs.existsSync(journalFile()) || fs.existsSync(baseFile()) ? peekJobs(rows) : []);

/** What one ledger row says of its spend. */
function rowState(row, ledgerState) {
  if (row.kind === "perp") return row.status === "released" || row.status === "rejected" || row.status === "never_placed" ? "failed" : PERP_OUTCOMES.includes(row.status) ? "settled" : "unresolved";
  const s = ledgerState.get(`ledger:${row.id}`);
  return s === "held" || s === undefined ? "unresolved" : s;
}

/** Every job the ledger or the authority knows, oldest first. A reservation from before job ids is named `ledger:<id>`. */
export function allJobs() {
  const ledger = read();
  const ledgerState = new Map(jobsFromRows(ledger.rows).jobs.map((j) => [j.job_id, j.state]));
  const jobs = new Map();
  const rows = [...actions(ledger).filter((a) => ["send", "x402", "swap", "bridge", "order", "checkout"].includes(a.kind)), ...perpOrders(ledger)];
  for (const { job_digest: _, ...row } of rows) {
    const id = row.job_id ?? `ledger:${row.id}`;
    if (!jobs.has(id)) jobs.set(id, { job_id: id, ledger: [], authority: null });
    jobs.get(id).ledger.push({ ...row, state: rowState(row, ledgerState) });
  }
  for (const job of authorityJobs(ledger.rows)) {
    if (!jobs.has(job.job_id)) jobs.set(job.job_id, { job_id: job.job_id, ledger: [], authority: null });
    jobs.get(job.job_id).authority = job;
  }
  return [...[...jobs.values()].map(describe), ...exchangeJobs()].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
}

/**
 * The orders in the exchange's own record, each an entry of its own marked `kind: "exchange"`. They are listed here and nowhere
 * added to anything onchain: an exchange order is not a ledger row, takes nothing from the onchain limits and is no hold.
 */
const DAMAGED = "The exchange record is damaged and only part of it could be read, so exchange orders may be missing here.";
const exchangeDamaged = () => Boolean(readExchangeLedger().damaged);

function exchangeJobs() {
  return [...ordersFrom(readExchangeLedger().rows).values()].map((o) => {
    const filled = (dec(o.filled_size) ?? 0n) > 0n || o.status === "filled";
    const state = !CLOSED.includes(o.status) ? "unresolved" : filled ? "settled" : "failed";
    return {
      job_id: o.job_id,
      kind: "exchange",
      state,
      created_at: o.created_at,
      terms: o.terms,
      reservation: null,
      steps: [],
      in_authority: false,
      references: [o.order_id, o.client_order_id].filter((x) => typeof x === "string"),
      actions: [{ kind: "exchange", ...orderView(o) }],
      open: state === "unresolved" ? ["the exchange record shows no final state: `sato-agent reconcile` asks the exchange"] : [],
    };
  });
}

function describe({ job_id, ledger, authority }) {
  const states = ledger.map((r) => r.state);
  const fromLedger = states.includes("unresolved") ? "unresolved" : states.includes("settled") ? "settled" : states.length ? "failed" : null;
  const state = authority?.state ?? fromLedger;
  const references = [...new Set([authority?.provider_ref, ...ledger.flatMap((r) => [r.tx, r.approve_tx, r.order_id, r.cloid])].filter((x) => typeof x === "string"))];
  const open = [];
  if (authority && OPEN.includes(authority.state)) open.push(authority.state === "reserved" ? "reserved and never sent: the spending authority stops counting it after 24 hours" : "no final outcome is recorded");
  if (states.includes("unresolved")) open.push("the ledger shows no final status, so it counts against the limits until resolved: `sato-agent reconcile` looks up what became of it");
  return {
    job_id,
    state,
    created_at: authority?.created_at ?? ledger[0]?.first_ts ?? ledger[0]?.reserved_at ?? null,
    terms: authority?.terms ?? null,
    reservation: authority?.reservation ?? null,
    steps: authority?.steps ?? [],
    ...(authority?.exception ? { grant_exception: authority.exception } : {}),
    in_authority: Boolean(authority),
    references,
    actions: ledger.map(withoutQuery),
    open,
  };
}

/** A paid link can carry a key in its query, and a tool of the MCP server shows this: the link is cut to its address, as `overview` cuts it. */
function withoutQuery(row) {
  if (typeof row.url !== "string") return row;
  try {
    const u = new URL(row.url);
    return { ...row, url: `${u.origin}${u.pathname}` };
  } catch {
    return { ...row, url: null };
  }
}

const amountOf = (j) => {
  const a = j.actions[0];
  if (a?.amount !== undefined) return `${a.amount} ${a.asset ?? ""}`.trim();
  if (typeof j.terms?.usd === "number") return `$${j.terms.usd}`;
  if (typeof a?.usd === "number") return `$${a.usd}`;
  if (typeof a?.notional_usd === "number") return `$${a.notional_usd} notional`;
  return j.terms?.amount_units ? `${j.terms.amount_units} units of ${j.terms.asset}` : "amount unknown";
};
const line = (j) =>
  clean(
    j.kind === "exchange"
      ? `${j.job_id}  ${j.state}  exchange  ${j.terms.product}  ${j.terms.side} ${j.actions[0].size} at ${j.terms.limit_price}  ${j.created_at}`
      : `${j.job_id}  ${j.state}  ${j.actions[0]?.kind ?? j.terms?.operation ?? "?"}  ${j.actions[0]?.chain ?? j.terms?.chain ?? "?"}  ${amountOf(j)}  ${j.created_at ?? ""}`,
    300,
  );

const HOUR = 3_600_000;

/**
 * What can resolve a held spend. `pay --collect` and `sign release` apply to some only; `holds clear` is the owner's way out of all,
 * of a signed x402 payment only once it can no longer be used (`until`).
 */
const resolveWith = (job_id, o, waiting, until = null) => [
  ...(o ? ["sato-agent reconcile"] : []),
  ...(o?.kind === "x402" && collectable(o.row) ? ["sato-agent pay <the same link, method, data and headers> --collect"] : []),
  ...(o && waiting.has(o.id) ? [`sato-agent sign release ${o.id}`] : []),
  ...(until === null ? [`sato-agent holds clear ${job_id}`] : []),
];

/**
 * The spends counted because their outcome is not known: the ledger's unfinished spends (src/ledger.js unfinishedSpends, the same
 * ones the limits and `status` count) and the spending authority's held jobs. One spend is one entry, `source` says where it is held.
 */
function holdsNow(now = Date.now()) {
  const ledger = read();
  const open = unfinishedSpends(ledger);
  const waiting = new Set(signerPending(ledger).map((p) => p.id));
  const held = allJobs().filter((j) => j.in_authority && j.state === "held");
  const used = new Set();
  const age = (at) => (at ? Math.floor((now - Date.parse(at)) / HOUR) : null);
  const fromAuthority = (j) => ({ job_id: j.job_id, age_hours: age(j.created_at), usd: j.terms?.usd ?? null, amount_units: j.terms?.amount_units ?? null, asset: j.terms?.asset ?? null, chain: j.terms?.chain ?? null, to: j.terms?.payee ?? null, kind: j.terms?.operation ?? null, references: j.references });
  const list = open.map((o) => {
    const own = typeof o.row.job_id === "string" ? o.row.job_id : null;
    const free = held.filter((j) => !used.has(j.job_id));
    const twin = free.find((j) => j.job_id === `ledger:${o.id}`) ?? free.find((j) => j.job_id === own);
    if (twin) used.add(twin.job_id);
    const job_id = twin?.job_id ?? (own && open.filter((x) => x.row.job_id === own).length === 1 ? own : `ledger:${o.id}`);
    const entry = twin
      ? fromAuthority(twin)
      : {
          job_id,
          age_hours: age(o.first_ts),
          usd: o.usd,
          amount_units: o.row.amount_units ?? null,
          asset: o.row.asset_address ?? o.row.asset ?? o.row.asset_in ?? null,
          chain: o.chain,
          to: o.row.to ?? null,
          kind: o.kind,
          references: [...new Set([o.row.tx, o.row.approve_tx, o.row.order_id, o.row.signer_ref].filter((x) => typeof x === "string"))],
        };
    // A signed x402 payment whose authorization can still be used is not released: releasing it would let the same link be paid again.
    const until = o.kind === "x402" ? redeemableUntil(o.lines, now) : null;
    return { ...entry, source: twin ? "both" : "ledger", ledger_id: o.id, status: o.status, clearable_after: until === null ? null : new Date(until).toISOString(), resolve_with: resolveWith(job_id, o, waiting, until) };
  });
  const only = held.filter((j) => !used.has(j.job_id)).map((j) => ({ ...fromAuthority(j), source: "authority", ledger_id: null, status: null, clearable_after: null, resolve_with: resolveWith(j.job_id, null, waiting) }));
  return [...list, ...only];
}

function listHolds() {
  const list = holdsNow();
  const unfinished_usd = list.reduce((sum, h) => sum + (h.source === "authority" ? 0 : Math.round((Number(h.usd) || 0) * 1e6)), 0) / 1e6;
  const text = list.length
    ? [
        `${list.length} held spend(s): sent or possibly sent, outcome not recorded. Each counts against the limits until it is resolved, however old it is.`,
        ...list.flatMap((h) => [clean(`  ${h.job_id}  ${h.kind} on ${h.chain}  ${h.usd === null ? `${h.amount_units ?? "?"} units (no price)` : `$${h.usd}`}  ${h.age_hours}h old`, 300), clean(`    resolve with: ${h.resolve_with.join(" | ")}${h.clearable_after ? ` (\`holds clear\` from ${h.clearable_after}: the signed payment can still be used until then)` : ""}`, 400)]),
        "`reconcile` looks up what became of them and signs nothing. To stop counting one without proof, the owner runs: sato-agent holds clear <job-id>",
      ].join("\n")
    : "No held spends.";
  return out(text, { holds: list, authority: authorityMode(), unfinished_usd });
}

async function clearHeld(id) {
  const hold = holdsNow().find((h) => h.job_id === id);
  if (!hold) throw new PlainError(`no held spend has the job id ${clean(id, 110)}. See \`sato-agent holds\`.`);
  // Before the owner is asked: a yes would not change it.
  if (hold.clearable_after) {
    const collect = hold.resolve_with.some((c) => c.endsWith("--collect")) ? "`sato-agent pay <the same link, method, data and headers> --collect` and " : "";
    throw new Refused([{ rule: STILL_REDEEMABLE, limit: "released only once the signed payment can no longer be used", observed: hold.clearable_after, message: `this signed payment can still be used, so releasing it could get the same thing paid twice. \`holds clear\` can release it from ${hold.clearable_after}. Until then: ${collect}\`sato-agent reconcile\`. Nothing was changed.` }]);
  }
  const amount = hold.usd === null ? `${hold.amount_units ?? "an unknown number of"} units (no price)` : `$${hold.usd}`;
  await authorizeOwner({ cmd: "holds clear", job: id, ledger_id: hold.ledger_id, chain: hold.chain, usd: hold.usd, amount_units: hold.amount_units, to: hold.to }, [`Stop counting held job ${id}: ${hold.kind} of ${amount} on ${hold.chain}, ${hold.age_hours}h old.`, ...(hold.references.length ? [`Reference: ${hold.references.join(", ")}`] : []), NOT_PROOF]);
  const { rows } = read();
  // A held spend made with the switch off is listed before it is written down. As at a send, nothing is taken from a ledger
  // that does not check out: a hold already in the authority's record can still be cleared, and the ledger is left as it is.
  const { frozen } = readKitFolder();
  let cleared = false;
  let why = "it is no longer held";
  // The authority's record, where there is one: clearing never makes one.
  if (fs.existsSync(journalFile()) || fs.existsSync(baseFile())) {
    const authority = createAuthority();
    if (!frozen.length) {
      if (authorityMode() === "on") authority.adopt(rows);
      syncJobs(authority, rows);
    }
    for (const job_id of new Set([id, ...(hold.ledger_id ? [`ledger:${hold.ledger_id}`] : [])])) {
      const r = authority.clearHold(job_id, { by: "owner", note: "cleared by the owner with `sato-agent holds clear`" });
      if (r.ok) cleared = true;
      else why = r.reason;
    }
  }
  const released = hold.ledger_id && !frozen.length ? releaseUnfinished(hold.ledger_id) : false;
  if (!cleared && !released) throw new PlainError(`the hold was not cleared: ${why}${frozen.length ? ". The folder is frozen, so nothing from its ledger is written down; see `sato-agent status`" : ""}`);
  const after = released ? "It no longer counts against the limits." : hold.ledger_id ? "The ledger was not changed, so it still counts there." : "The ledger has no unfinished spend for it.";
  return out(`Cleared the hold on ${id}. ${NOT_PROOF}\n${after}`, { cleared: id, note: NOT_PROOF, released_ledger_id: released ? hold.ledger_id : null, authority_hold_cleared: cleared });
}

export async function main(command, args) {
  switch (command) {
    case "job": {
      if (args.length !== 1) throw new UsageError("use `sato-agent job <job-id>`");
      // One id can name an onchain job and an exchange order: the onchain one is `job`, the order is beside it.
      const [job, order] = allJobs()
        .filter((j) => j.job_id === args[0])
        .sort((a, b) => Number(a.kind === "exchange") - Number(b.kind === "exchange"));
      // Never "no such job" from a record read only in part.
      if (!job) throw new PlainError(exchangeDamaged() ? `no job ${clean(args[0], 110)} was found. ${DAMAGED}` : `no job ${clean(args[0], 110)} is on record here. A command that reserved nothing (a refusal, a dry run) leaves none.`);
      const show = (j) => [line(j), ...(j.references.length ? [`  references: ${j.references.join(", ")}`] : []), ...j.actions.map((a) => clean(`  ${j.kind === "exchange" ? "exchange record" : "ledger"}: ${a.kind} ${a.status}${a.explorer ? `  ${a.explorer}` : ""}`, 300)), ...j.open.map((o) => `  open: ${o}`)];
      const damaged = exchangeDamaged();
      return out([...show(job), ...(order ? show(order) : []), ...(damaged ? [DAMAGED] : [])].join("\n"), { job, ...(order ? { exchange_order: order } : {}), ...(damaged ? { exchange_record_damaged: true } : {}) });
    }
    case "jobs": {
      const limit = flags.limit === undefined ? 20 : Number(flags.limit);
      if (!Number.isInteger(limit) || limit < 1) throw new UsageError("--limit must be a whole number of 1 or more");
      const all = allJobs().filter((j) => !flags.open || !ENDED.includes(j.state));
      const list = all.slice(-limit).reverse();
      const damaged = exchangeDamaged();
      const text = [...(list.length ? list.map(line) : [damaged ? "No jobs were found." : "No jobs on record."]), ...(damaged ? [DAMAGED] : [])].join("\n");
      return out(text, { jobs: list, total: all.length, ...(damaged ? { exchange_record_damaged: true } : {}) });
    }
    case "holds": {
      const [sub, id] = args;
      if (sub === undefined) return listHolds();
      if (sub === "clear" && args.length === 2) return clearHeld(id);
      throw new UsageError("use `sato-agent holds` or `sato-agent holds clear <job-id>`");
    }
    case "authority": {
      const [sub] = args;
      if (!(sub === "shadow-report" && args.length === 1)) throw new UsageError("use `sato-agent authority shadow-report`");
      const trimmed = trimShadow();
      const report = shadowReport();
      const text = [`Shadow log: ${report.lines} lines, ${report.agree} agree, ${report.disagree} disagree, ${report.not_compared} not compared.`, ...Object.entries(report.by_command).map(([k, v]) => clean(`  ${k}: ${v.agree} agree, ${v.disagree} disagree, ${v.not_compared} not compared`, 200)), ...Object.entries(report.disagreements_by_rule).map(([k, v]) => clean(`  rule ${k}: ${v.ledger_only} refused by the ledger only, ${v.authority_only} by the authority only`, 200))].join("\n");
      return out(text, { shadow_report: { ...report, trimmed } });
    }
    default:
      throw new UsageError("unknown command");
  }
}
