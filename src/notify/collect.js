// Turns what the kit has recorded into alerts. It reads the ledger (and the stop and the sales) after the fact, so no signing,
// ledger or policy code calls it: a record is on disk before an alert about it exists, and a run that crashed is picked up by the next.
//
// notify/cursor.json remembers how far the ledger was read: {lines, hash (of the last line read), since (when alerting began)}.

import { createHash } from "node:crypto";
import { join } from "node:path";
import { readExchangeLedger } from "../exchange/ledger.js";
import { ledgerLines } from "../integrity.js";
import { PERP_KIND } from "../ledger.js";
import { sales, salesFile, shown } from "../sell/ledger.js";
import { readStop } from "../stop.js";
import { home, readJson, readLines, writePrivate } from "../store.js";
import { SPEND_KINDS, event, originOnly, txLink } from "./events.js";
import { ensureNotifyDir, notifyDir } from "./outbox.js";

export const cursorFile = () => join(notifyDir(), "cursor.json");
const sha = (s) => createHash("sha256").update(s).digest("hex");

const DONE = ["confirmed", "filled", "registered"];
const FAILED = ["failed", "cancelled", "signed_not_sent"];
const UNKNOWN = ["signed_unconfirmed", "signed_unsettled"];
const SPENDS = new Set([...SPEND_KINDS, "giftcard"]);

const spendData = (a) => ({
  kind: a.kind,
  chain: a.chain,
  to_chain: a.to_chain,
  amount: a.amount_in ?? a.amount,
  asset: a.asset_in ?? a.asset,
  to_asset: a.asset_out,
  usd: a.unpriced === true ? undefined : a.usd,
  to: a.to,
  tx: a.tx,
  explorer: txLink(a.chain, a.tx),
  status: a.status,
  what: a.delivery === "failed" ? "paid, and the delivery failed" : undefined,
});

const perpData = (a) => ({ kind: "perp order", market: a.coin, side: a.side, size: a.filled_size ?? a.size, avg_price: a.avg_px, usd: a.notional_usd, status: a.status });

function intentData(intent, ref) {
  const i = intent && typeof intent === "object" ? intent : {};
  return {
    cmd: i.cmd,
    chain: i.chain,
    to_chain: i.to_chain,
    amount: i.amount,
    asset: i.asset,
    usd: i.usd,
    to: typeof i.to === "string" ? originOnly(i.to) : undefined,
    token: i.token,
    market: i.market,
    side: i.side,
    size: i.size,
    approval_ref: ref,
    what: "The agent asked for the owner's approval. The code is shown where the command ran; it is not in this alert.",
  };
}

/** The events of one new ledger line. `a`: every line with this id merged, up to this one. */
function fromRow(row, a) {
  const make = (id, type, data) => event({ id, type, ts: row.ts, data });
  if (a.kind === "approval") return row.status === "requested" ? [make(`${row.id}:needs_owner`, "needs_owner", intentData(row.intent, row.id))] : [];
  if (a.kind === "stop") {
    const since = row.since ?? row.ts;
    if (row.status === "stopped") return [make(`stop:${since}`, "stopped", { since })];
    return row.status === "resumed" ? [make(`resume:${since}`, "resumed", { since })] : [];
  }
  if (a.kind === "policy") {
    return (Array.isArray(row.queued) ? row.queued : []).map((q) => make(`raise:${q.part}:${q.effective_at}:scheduled`, "raise_scheduled", { part: q.part, change: q.change, effective_at: q.effective_at }));
  }
  if (a.kind === "extension") {
    const type = row.status === "selected" ? "extension_granted" : ["stopped", "disabled", "set_aside"].includes(row.status) ? "extension_disabled_changed" : null;
    return type ? [make(`${row.id}:${type}`, type, { what: `Extension ${row.ext}`, status: row.status })] : [];
  }
  if (a.kind === "automation") {
    return row.status === "disabled" ? [make(`${row.id}:automation_disabled`, "automation_disabled", { rule_id: row.rule, status: "disabled" })] : [];
  }
  const perp = a.kind === PERP_KIND;
  if ((!perp && !SPENDS.has(a.kind)) || typeof row.status !== "string" || typeof row.id !== "string") return [];
  if (perp) return row.status === "filled" || row.status === "partially_filled" ? [make(`${row.id}:spend_completed`, "spend_completed", perpData(a))] : [];
  if (a.kind === "giftcard") {
    const type = row.status === "delivered" ? "spend_completed" : row.status === "failed" ? "spend_failed" : null;
    return type ? [make(`${row.id}:${type}`, type, { kind: "gift card", status: row.status })] : [];
  }
  const type = DONE.includes(row.status) ? "spend_completed" : FAILED.includes(row.status) ? "spend_failed" : UNKNOWN.includes(row.status) ? "spend_unknown" : null;
  return type ? [make(`${row.id}:${type}`, type, spendData(a))] : [];
}

/** A queued raise whose time has come and that no later change removed or replaced first. */
function raisesInEffect(rows, since, now) {
  const out = [];
  rows.forEach((row, i) => {
    if (row?.kind !== "policy" || !Array.isArray(row.queued)) return;
    for (const q of row.queued) {
      const at = Date.parse(q.effective_at);
      if (!(at <= now && at >= since)) continue;
      const removed = rows.slice(i + 1).some((s) => s?.kind === "policy" && Date.parse(s.ts) < at && s.to?.pending?.[q.part]?.effective_at !== q.effective_at);
      if (!removed) out.push(event({ id: `raise:${q.part}:${q.effective_at}:effective`, type: "raise_effective", ts: q.effective_at, data: { part: q.part, change: q.change, effective_at: q.effective_at } }));
    }
  });
  return out;
}

function settledSales(since) {
  return sales(readLines(salesFile()).rows)
    .filter((s) => s.status === "settled" && Date.parse(s.ts) >= since)
    .map((s) => {
      const v = shown(s);
      return event({ id: `sale:${s.id}`, type: "sale_settled", data: { kind: "sale", chain: s.chain, amount: v.amount, asset: s.asset, payer: s.payer, tx: s.tx, explorer: txLink(s.chain, s.tx) } });
    });
}

// The automation runner (src/automation, when the kit has it) keeps one line per step of a run; how a run ended is read from there.
const RUN_EVENTS = { ok: "automation_ran", refused: "automation_refused", capped: "automation_refused", needs_approval: "automation_refused" };

function automationRuns(since) {
  return readLines(join(home(), "automation-runs.jsonl"))
    .rows.filter((r) => RUN_EVENTS[r?.state] && typeof r.id === "string" && Date.parse(r.at) >= since)
    .map((r) => event({ id: `${r.id}:${r.state}`, type: RUN_EVENTS[r.state], ts: r.at, data: { rule_id: r.rule, status: r.state, usd: r.usd, rules: Array.isArray(r.rules) ? r.rules.map((rule) => ({ rule })) : undefined } }));
}

// The exchange has its own record (src/exchange/ledger.js). An order is "placed" once the exchange gave it an id, and is filled or
// cancelled when the kit records that, which it does when it looks: `exchange reconcile`, the next order, or a cancel.
const OVER = { filled: "exchange_order_filled", cancelled: "exchange_order_cancelled", expired: "exchange_order_cancelled" };

function exchangeEvents(since, now) {
  const { rows } = readExchangeLedger();
  const out = [];
  const orders = new Map();
  rows.forEach((row, i) => {
    if (row.kind === "raise") {
      const data = { venue: "Coinbase Advanced Trade", part: "exchange limits", effective_at: row.effective_at };
      if (Date.parse(row.t) >= since) out.push(event({ id: `raise:exchange:${row.effective_at}:scheduled`, type: "raise_scheduled", ts: row.t, data }));
      const at = Date.parse(row.effective_at);
      const removed = rows.slice(i + 1).some((s) => ["raise", "lower", "disable"].includes(s.kind) && Date.parse(s.t) < at);
      if (!removed && at <= now && at >= since) out.push(event({ id: `raise:exchange:${row.effective_at}:effective`, type: "raise_effective", ts: row.effective_at, data }));
      return;
    }
    if (row.kind !== "order" && row.kind !== "update") return;
    const known = orders.get(row.client_order_id);
    if (row.kind === "update" && !known) return;
    const o = row.kind === "order" ? { row: { ...row }, at: {} } : known;
    if (row.kind === "update") Object.assign(o.row, row);
    orders.set(row.client_order_id, o);
    if (o.row.order_id) o.at.placed ??= row.t;
    if (OVER[o.row.status]) o.at.over ??= row.t;
    if (o.row.status === "unknown") o.at.unknown ??= row.t;
  });
  for (const [cid, { row: o, at }] of orders) {
    const data = {
      kind: "exchange order",
      venue: "Coinbase Advanced Trade",
      market: o.terms?.product,
      side: o.terms?.side,
      size: o.base_size,
      limit_price: o.terms?.limit_price,
      order_id: o.order_id,
      status: o.status,
    };
    const tell = (id, type, ts, more = {}) => {
      if (Date.parse(ts) >= since) out.push(event({ id: `exchange:${cid}:${id}`, type, ts, data: { ...data, ...more } }));
    };
    if (at.placed && !["rejected", "not_sent"].includes(o.status)) tell("placed", "exchange_order_placed", at.placed, { status: "placed" });
    if (at.over && OVER[o.status]) tell(o.status, OVER[o.status], at.over, { filled_size: o.filled_size, avg_price: o.average_filled_price, usd: o.filled_value, fee: o.total_fees });
    if (at.unknown && o.status === "unknown") tell("unknown", "spend_unknown", at.unknown, { what: "The exchange order's outcome is not known. Do not send it again; `sato-agent exchange reconcile` looks it up." });
  }
  return out;
}

const tried = (fn) => {
  try {
    return fn();
  } catch {
    return []; // a damaged sales or stop file never keeps the ledger's alerts from going out
  }
};

/**
 * The events recorded since the last read, and `save()` to move the cursor, which the caller runs AFTER the events are in the outbox
 * (a crash between the two reads them again, and their ids drop the repeat).
 * `from`: with no cursor yet, take what was recorded from this time on; without it, start at the end of the ledger.
 */
export function collect({ now = Date.now(), from = null } = {}) {
  const { raw, rows: all, cut } = ledgerLines();
  const count = cut ? raw.length - 1 : raw.length;
  const rows = all.slice(0, count);
  const cursor = readJson(cursorFile());
  const since = cursor?.since ? Date.parse(cursor.since) : (from ?? now);
  let start = count;
  if (cursor) {
    // A ledger that no longer holds the line last read was replaced or repaired: nothing old is told again.
    if (cursor.lines === 0 || (cursor.lines <= count && sha(raw[cursor.lines - 1]) === cursor.hash)) start = cursor.lines;
  } else if (from !== null) {
    const first = rows.findIndex((r) => Date.parse(r?.ts) >= from);
    if (first >= 0) start = first;
  }

  const events = [];
  const merged = new Map();
  rows.forEach((row, i) => {
    if (!row) return;
    const a = typeof row.id === "string" ? { ...merged.get(row.id), ...row } : row;
    if (typeof row.id === "string") merged.set(row.id, a);
    if (i >= start) events.push(...fromRow(row, a));
  });
  events.push(...raisesInEffect(rows.filter(Boolean), since, now));
  events.push(...tried(() => {
    const s = readStop();
    return s?.stopped && s.since && Date.parse(s.since) >= since ? [event({ id: `stop:${s.since}`, type: "stopped", data: { since: s.since } })] : [];
  }));
  events.push(...tried(() => settledSales(since)));
  events.push(...tried(() => automationRuns(since)));
  events.push(...tried(() => exchangeEvents(since, now)));

  const save = () => {
    ensureNotifyDir();
    writePrivate(cursorFile(), JSON.stringify({ lines: count, hash: count ? sha(raw[count - 1]) : null, since: new Date(since).toISOString() }) + "\n", { atomic: true });
  };
  return { events, save };
}
