// What `overview` takes from the ledger rows alone: the tokens the agent bought, the spends not finished, and the commitments still
// open. Pure: it reads the rows it is given and nothing else.

import { getAddress, isAddress, parseUnits, zeroAddress } from "viem";
import { bridgeFacts } from "../bridge/run.js";
import { NATIVE_PLACEHOLDER, isEvm, isKnownChain } from "../chains.js";
import { unfinishedSpends } from "../reconcile.js";
import { clean, cleanOrNull } from "../text.js";
import { x402Facts, x402Rows } from "../x402-unfinished.js";
import { pinnedStables } from "./chain.js";

/** The newest entries shown of each list that only grows. */
const SHOWN = 20;
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SOLANA_NATIVE_MINT = "So11111111111111111111111111111111111111112";

/** One row per action: the lines of an id, later values over earlier ones, and `failed` never taken back. */
export function actionsOf(rows) {
  const byId = new Map();
  for (const e of rows) {
    if (typeof e?.id !== "string") continue;
    const prev = byId.get(e.id);
    const next = { ...prev, ...Object.fromEntries(Object.entries(e).filter(([, v]) => v !== null && v !== undefined)), first_ts: prev?.first_ts ?? e.ts };
    byId.set(e.id, prev?.status === "failed" ? { ...next, status: "failed" } : next);
  }
  return [...byId.values()];
}

/** Tokens (not a coin, not a pinned stablecoin) the ledger shows arriving by a confirmed swap or a filled bridge: chain -> [{ symbol, id }]. */
export function boughtTokens(actions) {
  const out = new Map();
  for (const a of actions) {
    const bridge = a.kind === "bridge";
    if (!(a.kind === "swap" && a.status === "confirmed") && !(bridge && a.status === "filled")) continue;
    const chain = bridge ? a.chain_out : a.chain;
    if (!isKnownChain(chain)) continue;
    // Solana swaps keep the mint itself as the asset's name; EVM rows and bridges keep the contract in token_out.
    const raw = a.token_out ?? (isEvm(chain) ? null : a.asset_out);
    if (typeof raw !== "string") continue;
    let id;
    if (isEvm(chain)) {
      if (!isAddress(raw, { strict: false }) || raw.toLowerCase() === zeroAddress || raw.toLowerCase() === NATIVE_PLACEHOLDER.toLowerCase()) continue;
      id = getAddress(raw.toLowerCase());
    } else {
      if (!SOLANA_ADDRESS.test(raw) || raw === SOLANA_NATIVE_MINT || raw === "11111111111111111111111111111111") continue;
      id = raw;
    }
    if (pinnedStables(chain).some((s) => (isEvm(chain) ? s.id.toLowerCase() === id.toLowerCase() : s.id === id))) continue;
    if (!out.has(chain)) out.set(chain, new Map());
    out.get(chain).set(id, { symbol: clean(a.asset_out, 44), id });
  }
  return new Map([...out].map(([chain, m]) => [chain, [...m.values()]]));
}

/** The unfinished spends, split: `reservations` (reserved, nothing recorded as signed) and `held` (signed or sent, outcome not recorded). */
export function openSpends(ledger) {
  const all = unfinishedSpends(ledger).map((u) => ({
    job: u.id,
    kind: u.kind,
    status: u.status,
    chain: u.chain ?? null,
    asset: cleanOrNull(u.row.asset_in ?? u.row.asset ?? null, 44),
    usd: u.usd,
    first_ts: u.first_ts,
    row: u.row,
  }));
  const reserved = (u) => u.status === (u.kind === "perp" ? "reserved" : "submitted");
  return { reservations: all.filter(reserved), held: all.filter((u) => !reserved(u)), all };
}

/** What of one stablecoin the unfinished spends still claim, in its units; null when one of them has no amount on record. */
export function heldUnits(spends, chain, stable) {
  let units = 0n;
  for (const u of spends) {
    if (u.kind === "perp" || u.chain !== chain || u.asset !== stable.symbol) continue;
    const value = u.kind === "swap" || u.kind === "bridge" ? u.row.amount_in : (u.row.amount ?? u.usd);
    const text = typeof value === "number" ? value.toFixed(stable.decimals) : String(value ?? "");
    if (!/^\d+(\.\d+)?$/.test(text)) return null;
    units += parseUnits(text, stable.decimals);
  }
  return units;
}

/**
 * Token approvals of swaps and bridges that the ledger does not show as closed. A finished trade whose line says nothing about its
 * approval used all of it; one that failed, was left open, was not checked, or is still unfinished may have left it standing.
 */
export function openAllowances(actions) {
  const out = new Map();
  for (const a of actions) {
    if ((a.kind !== "swap" && a.kind !== "bridge") || !a.approve_tx || a.allowance === "reset" || a.allowance === "none_left") continue;
    if (!a.allowance && ["confirmed", "filled", "sent", "cancelled"].includes(a.status)) continue;
    const spender = a.allowance_spender ?? a.to ?? null;
    const token = a.allowance_token ?? a.token_in ?? null;
    const holder = cleanOrNull(a.signer_address, 66); // the wallet that signed the approval, whatever is chosen today
    out.set(`${a.chain} ${String(token).toLowerCase()} ${String(spender).toLowerCase()} ${String(holder).toLowerCase()}`, {
      job: a.id,
      chain: a.chain ?? null,
      token: cleanOrNull(token, 66),
      symbol: cleanOrNull(a.asset_in, 44),
      spender: cleanOrNull(spender, 66),
      recorded: cleanOrNull(a.allowance ?? `${a.kind} ${a.status}`, 40),
      amount_units: cleanOrNull(a.allowance_left_units, 80),
      approve_tx: cleanOrNull(a.approve_tx, 100),
      ...(holder ? { held_by: holder } : {}),
      ...(holder && a.allowance === "left_open" ? { how_to_remove: `From the wallet ${holder}, send approve(${cleanOrNull(spender, 66)}, 0) on the token contract ${cleanOrNull(token, 66)} on ${a.chain}. It moves no tokens and costs gas.` } : {}),
    });
  }
  return [...out.values()];
}

/** The open approvals the kit tried to take back and could not, where only the wallet that signed them can: `sign pending` lists these. */
export const standingAllowances = (actions) =>
  openAllowances(actions.filter((a) => a.allowance === "left_open" && a.allowance_error && (a.allowance_wallet_unreachable === true || (a.signer && a.signer !== "local"))));

/** Bridges with no end on record. */
export function pendingBridges(actions) {
  return actions
    .filter((a) => a.kind === "bridge" && !["filled", "cancelled", "failed"].includes(a.status))
    .map((a) => ({
      job: a.id,
      from_chain: a.chain ?? null,
      to_chain: a.chain_out ?? null,
      status: clean(a.status, 40),
      amount_in: cleanOrNull(a.amount_in, 40),
      asset_in: cleanOrNull(a.asset_in, 44),
      take_amount: cleanOrNull(a.take_amount, 40),
      asset_out: cleanOrNull(a.asset_out, 44),
      order_id: cleanOrNull(a.order_id, 80),
      ...bridgeFacts({ ledger_status: a.status }),
      first_ts: a.first_ts,
    }));
}

/** Purchases (gift cards and store orders) with what the ledger last recorded about payment and delivery. No seller is asked. */
export function purchases(actions, rows) {
  const notes = new Map(rows.filter((e) => e?.kind === "giftcard" && typeof e.invoice_id === "string").map((e) => [e.invoice_id, e.status]));
  const list = [];
  for (const a of actions) {
    const card = a.kind === "x402" && a.purchase === "giftcard";
    if (!card && a.kind !== "order") continue;
    const payment = card ? x402Facts(a).payment : a.status === "confirmed" ? "settled" : a.status === "failed" && !(a.released_with === "holds clear" && a.reconciled !== true) ? "not_settled" : "unknown";
    const note = card ? notes.get(a.invoice_id) : null;
    const delivery = note === "delivered" || note === "failed" ? note : null;
    const state = delivery ?? (payment === "settled" ? "paid" : payment === "not_settled" || payment === "not_signed" ? "not_paid" : "payment_unknown");
    list.push({
      job: a.id,
      type: card ? "giftcard" : "order",
      chain: a.chain ?? null,
      usd: typeof a.usd === "number" ? a.usd : null,
      reference: cleanOrNull(card ? a.invoice_id : a.order_id, 80),
      title: cleanOrNull(card ? a.product : a.title, 120),
      state,
      payment,
      delivery,
      first_ts: a.first_ts,
    });
  }
  return { total: list.length, shown: list.slice(-SHOWN) };
}

/** Paid requests (not purchases) whose answer this computer has not recorded as delivered, though the payment is or may be settled. */
export function x402Awaiting(ledger) {
  const list = [];
  for (const r of x402Rows(ledger)) {
    if (r.purchase || r.given_up === true) continue;
    const f = x402Facts(r);
    if (f.delivery === "delivered" || f.delivery === null || f.payment === "not_signed" || f.payment === "not_settled") continue;
    list.push({
      job: r.id,
      chain: r.chain ?? null,
      usd: typeof r.usd === "number" ? r.usd : null,
      to: cleanOrNull(r.to, 66),
      resource: resourceOf(r.url),
      payment: f.payment,
      delivery: f.delivery,
      first_ts: r.first_ts,
    });
  }
  return { total: list.length, shown: list.slice(-SHOWN) };
}

/** The Sato Passport as this folder last recorded it (join, claim, proof). Sato Hub is not asked: that takes a signed sign-in. */
export function passportState(rows) {
  const last = rows.findLast((e) => e?.kind === "passport" && typeof e.passport === "string");
  return last ? { passport: clean(last.passport, 40), last_recorded: clean(last.status, 40), at: cleanOrNull(last.ts, 40) } : null;
}

/** A paid address without its query or anything before the host: those can carry a key. */
function resourceOf(url) {
  try {
    const u = new URL(url);
    return clean(`${u.origin}${u.pathname}`, 200);
  } catch {
    return null;
  }
}
