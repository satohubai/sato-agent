// The owner's summary of what the agent did, as fields. Read only: the ledger, the overview (balances, limits), the alert log for
// refusals (the ledger holds no line for a refusal), sales and automation runs. Unknown stays null; nothing is summed across chains
// except the overview's own labelled stablecoin total.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { roundUsd } from "../amount.js";
import { getChain, isKnownChain } from "../chains.js";
import { str } from "../exchange/amounts.js";
import { CLOSED, dayUse, exchangePaths, ordersFrom, readExchangeLedger, settingsFrom } from "../exchange/ledger.js";
import { peekSeal } from "../integrity.js";
import { activeSealed } from "../wallet-choice.js";
import { PERP_KIND, perpOrders, read } from "../ledger.js";
import { SPEND_KINDS, originOnly, txLink } from "../notify/events.js";
import { readOutbox } from "../notify/outbox.js";
import { actionsOf, openSpends, purchases } from "../overview/ledger.js";
import { readOverview } from "../overview/read.js";
import { sales, salesFile, shown, unresolved } from "../sell/ledger.js";
import { home, readLines } from "../store.js";
import { clean } from "../text.js";

export const DONE = ["confirmed", "filled", "registered", "partially_filled"];
const FAILED = ["failed", "cancelled", "signed_not_sent", "rejected", "canceled", "never_placed", "released"];
const UNKNOWN = ["signed_unconfirmed", "signed_unsettled"];
export const outcomeOf = (status) => (DONE.includes(status) ? "done" : FAILED.includes(status) ? "did not happen" : UNKNOWN.includes(status) ? "unknown" : "open");

const APPROVAL_MS = 15 * 60_000;
const short = (v, max = 80) => (v === undefined || v === null || v === "" ? null : clean(v, max));
const num = (v) => (v === undefined || v === null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

function actionRow(a) {
  return {
    time: a.first_ts,
    kind: short(a.kind === "x402" && a.purchase ? `x402 (${a.purchase})` : a.kind, 40),
    chain: short(a.chain, 30),
    status: short(a.status, 40),
    outcome: outcomeOf(a.status),
    amount: short(a.amount_in ?? a.amount, 40),
    asset: short(a.asset_in ?? a.asset, 60),
    to_asset: short(a.asset_out, 60),
    to: a.to ? short(originOnly(a.to), 100) : null,
    usd: a.unpriced === true ? null : num(a.usd),
    tx: short(a.tx, 100),
    explorer: txLink(a.chain, a.tx) ?? null,
  };
}

const perpRow = (o) => ({
  time: o.reserved_at,
  network: short(o.network, 20),
  market: short(o.coin, 30),
  side: short(o.side, 10),
  size: short(o.filled_size ?? o.size, 30),
  avg_price: short(o.avg_px, 30),
  notional_usd: num(o.notional_usd),
  status: short(o.status, 30),
  reduce_only: Boolean(o.reduce_only),
});

/** Spends grouped by chain and kind. USD is added only inside one group, and the ones with no price are counted, not guessed. */
export function byChainKind(actions, perps) {
  const groups = new Map();
  const add = (chain, kind, outcome, usd) => {
    const key = `${chain}|${kind}|${outcome}`;
    const g = groups.get(key) ?? { chain, kind, outcome, count: 0, usd: 0, usd_unknown: 0 };
    g.count += 1;
    if (usd === null) g.usd_unknown += 1;
    else g.usd = roundUsd(g.usd + usd);
    groups.set(key, g);
  };
  for (const a of actions) add(a.chain ?? "unknown", a.kind, a.outcome, a.usd);
  for (const p of perps) add(`hyperliquid ${p.network ?? ""}`.trim(), "perp order", outcomeOf(p.status), p.notional_usd);
  return [...groups.values()].sort((a, b) => `${a.chain}${a.kind}`.localeCompare(`${b.chain}${b.kind}`));
}

/**
 * Fees as the ledger rows record them. A rate is recorded, not the fee taken, so the dollar figure is the rate applied to the
 * recorded size of a spend that happened, and is called an estimate.
 */
export function fees(actions, perps) {
  const rows = [];
  let notRecorded = 0;
  for (const a of actions) {
    if (!["swap", "bridge"].includes(a.kind) || !DONE.includes(a.status)) continue;
    const bps = num(a.sato_fee_bps);
    if (bps === null) notRecorded += 1;
    const usd = a.unpriced === true ? null : num(a.usd);
    rows.push({
      time: a.first_ts,
      chain: short(a.chain, 30),
      kind: a.kind,
      sato_fee_bps: bps,
      sato_fee_estimate_usd: bps === null || usd === null ? null : roundUsd((usd * bps) / 10_000),
      on_usd: usd,
      recipient: short(a.sato_fee_recipient, 60),
      other_fee: short(a.fix_fee, 40),
    });
  }
  for (const o of perps) {
    if (!DONE.includes(o.status)) continue;
    const tenths = num(o.fee_tenths_bps);
    const size = num(o.filled_size);
    const px = num(o.avg_px);
    const usd = size === null || px === null ? null : roundUsd(size * px);
    if (o.builder && tenths === null) notRecorded += 1;
    if (!o.builder) continue;
    rows.push({
      time: o.reserved_at,
      chain: `hyperliquid ${o.network ?? ""}`.trim(),
      kind: "perp order",
      sato_fee_bps: tenths === null ? null : tenths / 10,
      sato_fee_estimate_usd: tenths === null || usd === null ? null : roundUsd((usd * tenths) / 100_000),
      on_usd: usd,
      recipient: short(o.builder, 60),
      other_fee: null,
    });
  }
  const chains = new Map();
  for (const r of rows) {
    const g = chains.get(r.chain) ?? { chain: r.chain, estimate_usd: 0, estimated: 0, not_estimated: 0 };
    if (r.sato_fee_estimate_usd === null) g.not_estimated += 1;
    else {
      g.estimated += 1;
      g.estimate_usd = roundUsd(g.estimate_usd + r.sato_fee_estimate_usd);
    }
    chains.set(r.chain, g);
  }
  return { rows, by_chain: [...chains.values()], rows_with_no_fee_recorded: notRecorded };
}

function refusalsSince(since) {
  const refused = readOutbox().filter((e) => e.type === "spend_refused" && Date.parse(e.ts) >= since);
  const byRule = new Map();
  for (const e of refused) {
    for (const r of e.data.rules ?? [{ rule: e.data.rule ?? "unknown" }]) {
      const g = byRule.get(r.rule) ?? { rule: clean(r.rule, 60), count: 0, last: e.ts };
      g.count += 1;
      g.last = e.ts;
      byRule.set(r.rule, g);
    }
  }
  return { total: refused.length, by_rule: [...byRule.values()] };
}

function automationSince(since) {
  const file = join(home(), "automation-runs.jsonl");
  if (!existsSync(file)) return null;
  const runs = readLines(file).rows.filter((r) => r && r.state !== "started" && Date.parse(r.at) >= since);
  return { runs: runs.slice(-50).map((r) => ({ time: r.at, rule: short(r.rule, 60), state: short(r.state, 30), usd: num(r.usd) })), total: runs.length };
}

function salesSince(since, now) {
  if (!existsSync(salesFile())) return null;
  const all = sales(readLines(salesFile()).rows);
  return all.filter((s) => Date.parse(s.ts) >= since).map((s) => ({ ...shown(s), chain: short(s.chain, 30), asset: short(s.asset, 40), payer: short(s.payer, 60), tx: short(s.tx, 100), reason: short(s.reason, 100), needs_look: unresolved(s, now) }));
}

/**
 * The exchange's own record, kept apart: its dollars are never added to onchain spending. Statuses are as the kit last recorded them.
 * Null when this folder has no such record; with a damaged record the 24-hour figures are unknown.
 */
function exchangeSince(since, now) {
  if (!existsSync(exchangePaths.ledger()) && !existsSync(exchangePaths.seal())) return null;
  const L = readExchangeLedger();
  const { active, pending } = settingsFrom(L.rows, now);
  const orders = ordersFrom(L.rows);
  const listed = [...orders.values()].filter((o) => !CLOSED.includes(o.status) || Date.parse(o.updated_at) >= since);
  const use = L.damaged ? null : dayUse(orders, now);
  const limits = (l) => (l ? { per_order_usd: short(l.per_order_usd, 30), per_day_usd: short(l.per_day_usd, 30), products: l.products ? l.products.map((p) => short(p, 30)) : null } : null);
  return {
    venue: "Coinbase Advanced Trade",
    damaged: L.damaged ? clean(L.damaged, 200) : null,
    limits: limits(active),
    pending_limits: pending ? { ...limits(pending.limits), effective_at: pending.effective_at } : null,
    filled_24h_usd: use ? str(use.filled) : null,
    set_aside_usd: use ? str(use.held) : null,
    total: listed.length,
    orders: listed.slice(-50).map((o) => ({
      time: o.created_at,
      job: short(o.job_id, 80),
      market: short(o.terms?.product, 30),
      side: short(o.terms?.side, 10),
      size: short(o.base_size, 30),
      limit_price: short(o.terms?.limit_price, 30),
      status: o.status === "reserved" ? "unknown" : short(o.status, 30),
      filled_size: short(o.filled_size, 30),
      filled_value_usd: short(o.filled_value, 30),
      exchange_fees_usd: short(o.total_fees, 30),
    })),
  };
}

/** Approvals asked for and neither used nor expired. The code on the line is never read into the report. */
function waitingApprovals(rows, now) {
  const used = new Set(rows.filter((r) => r?.kind === "approval" && r.status === "used").map((r) => r.code));
  return rows
    .filter((r) => r?.kind === "approval" && r.status === "requested" && !used.has(r.code) && Date.parse(r.ts) + APPROVAL_MS > now)
    .map((r) => ({ asked_at: r.ts, for: short(r.intent?.cmd, 40), expires_at: new Date(Date.parse(r.ts) + APPROVAL_MS).toISOString() }));
}

function openItems({ spending, approvals, held, bought, allowances, soldList, exchange }) {
  const items = [];
  if (exchange?.damaged) items.push(`The exchange record is damaged (${exchange.damaged}). No exchange order is placed until it is looked at.`);
  for (const o of exchange?.orders ?? []) if (o.status === "unknown") items.push(`Exchange order ${o.job} (${o.side} ${o.size} ${o.market}): the outcome is not known. \`sato-agent exchange reconcile\` looks it up.`);
  if (spending?.stopped) items.push("The kit is stopped. Nothing is spent until you run `sato-agent resume` and approve it.");
  for (const f of spending?.frozen ?? []) items.push(`Spending is frozen (${clean(f.rule, 40)}): ${clean(f.message, 300)}`);
  if (spending?.paused_until && Date.parse(spending.paused_until) > Date.now()) items.push(`Spending is paused until ${spending.paused_until}.`);
  if (spending?.limits_set === false) items.push("No spending limits are set, so the agent cannot spend.");
  for (const a of approvals) items.push(`An approval was asked for (${a.for ?? "a command"}) at ${a.asked_at}; it expires at ${a.expires_at}.`);
  for (const h of held) items.push(`Outcome unknown: ${h.kind} on ${h.chain ?? "an unnamed chain"}, status ${h.status}, since ${h.since}. It stays counted against the limits. Check it before anything is sent again.`);
  for (const p of bought) if (p.state !== "delivered") items.push(`Purchase ${p.title ?? p.job}: ${p.state.replaceAll("_", " ")}.`);
  for (const a of allowances) items.push(`A token approval is still open on ${a.chain}: ${a.symbol ?? "a token"} for ${a.spender}.`);
  for (const s of soldList ?? []) if (s.needs_look) items.push(`Sale ${s.id} at ${s.ts}: it is not known whether it was settled.`);
  return items;
}

/**
 * `since`: a time in ms (0: everything). `balances: false` reads no network: balances, limits and allowances are then null.
 * Every part that cannot be read is null and named in `notes`.
 */
export async function readReport({ since = 0, now = Date.now(), balances = true, overview = readOverview } = {}) {
  const notes = [];
  const part = async (what, fn, otherwise = null) => {
    try {
      return await fn();
    } catch (err) {
      notes.push({ what, reason: clean(err?.message ?? "could not be read", 200) });
      return otherwise;
    }
  };

  const seal = await part("the seal", () => peekSeal({ now }));
  const ledger = await part("the ledger", () => read());
  const rows = (ledger?.rows ?? []).filter(Boolean);
  const all = actionsOf(rows.filter((r) => r.kind !== PERP_KIND));
  const spendRows = all.filter((a) => SPEND_KINDS.includes(a.kind) && Date.parse(a.first_ts) >= since);
  const actions = spendRows.map(actionRow);
  const perpList = ledger ? perpOrders(ledger).filter((o) => Date.parse(o.reserved_at) >= since) : [];
  const perps = perpList.map(perpRow);
  const view = balances ? await part("balances and limits", () => overview({ now })) : null;
  for (const n of view?.notes ?? []) notes.push({ what: clean(n.what, 100), reason: clean(n.reason, 200) });

  const spends = ledger ? openSpends(ledger) : null;
  const held = (spends?.all ?? []).map((h) => ({ kind: short(h.kind, 30), chain: short(h.chain, 30), status: short(h.status, 40), asset: h.asset, usd: num(h.usd), since: h.first_ts }));
  const bought = ledger ? purchases(all, rows).shown.map((p) => ({ job: short(p.job, 60), type: short(p.type, 40), title: short(p.title ?? p.reference, 120), usd: num(p.usd), state: p.state })) : [];
  const soldList = await part("sales", () => salesSince(since, now));
  const approvals = waitingApprovals(rows, now);
  const exchange = await part("the exchange record", () => exchangeSince(since, now));
  const spending = view?.spending ?? null;
  const allowances = (view?.commitments?.allowances ?? []).map((a) => ({ chain: short(a.chain, 30), symbol: short(a.symbol, 44), spender: short(a.spender, 60) }));

  return {
    generated_at: new Date(now).toISOString(),
    since: since ? new Date(since).toISOString() : null,
    wallet: activeSealed(seal?.wallet),
    balances: view
      ? {
          read_at: view.read_at,
          chains: view.chains.map((c) => ({
            chain: c.chain,
            label: isKnownChain(c.chain) ? getChain(c.chain).label : clean(c.chain, 30),
            address: c.address ?? null,
            status: c.status,
            reason: short(c.reason, 200),
            gas: c.native ? { symbol: short(c.native.symbol, 20), amount: c.native.amount, usd: c.native.usd } : null,
            stablecoins: (c.stablecoins ?? []).map((t) => ({ symbol: short(t.symbol, 44), amount: t.amount })),
            tokens: (c.tokens ?? []).map((t) => ({ symbol: short(t.symbol, 44), amount: short(t.amount, 60), usd: num(t.usd) })),
          })),
          stablecoins_total: view.stablecoins_total ?? null,
        }
      : null,
    spending,
    actions,
    perps: { orders: perps, account: view?.perps?.enabled ? { network: short(view.perps.network, 20), status: short(view.perps.status, 40), account_value: view.perps.account_value ?? null } : null },
    by_chain_kind: byChainKind(actions, perps),
    refusals: refusalsSince(since),
    held,
    purchases: bought,
    sales: soldList,
    automation: await part("automation runs", () => automationSince(since)),
    fees: fees(spendRows, perpList),
    exchange_account: exchange,
    open_items: openItems({ spending, approvals, held, bought, allowances, soldList, exchange }),
    notes,
  };
}
