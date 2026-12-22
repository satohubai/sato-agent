// The exchange's own record: exchange-ledger.jsonl in the kit's folder, one JSON line per event, each line carrying the hash of the
// line before it, and exchange-seal.json with the number of lines and the hash of the last one (the way src/integrity.js keeps the
// onchain ledger). There is no secret in either, so this catches damage and a hand edit of the past, not a writer who redoes both.
//
// It holds the owner's exchange limits and every order the kit placed. Exchange amounts are never added to onchain spending, and
// src/ledger.js knows nothing of them. No credential is ever written here.

import fs from "node:fs";
import { join } from "node:path";
import { ZERO_HASH, sha256 } from "../integrity.js";
import { ensureHome, home, withLock, writePrivate } from "../store.js";
import { dec, floorTo, max, mulUp, str, sum } from "./amounts.js";

export const exchangePaths = { ledger: () => join(home(), "exchange-ledger.jsonl"), seal: () => join(home(), "exchange-seal.json") };
export const DAY_MS = 24 * 60 * 60 * 1000;
/** Order states that nothing more will happen to. */
export const CLOSED = Object.freeze(["filled", "cancelled", "expired", "failed", "rejected", "not_sent", "not_found"]);

/** One writer at a time: a limit is read and the order written under the same lock. */
export const withExchangeLock = (fn) => withLock(fn, { name: "exchange", waitMs: 120_000 });

const read = (path) => {
  try {
    return fs.readFileSync(path, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
};

/** { rows, raw, damaged }: `damaged` says why the record cannot be relied on, or is null. No files at all = an empty record. */
export function readExchangeLedger() {
  const text = read(exchangePaths.ledger());
  const sealText = read(exchangePaths.seal());
  if (text === null && sealText === null) return { rows: [], raw: [], damaged: null };
  const raw = (text ?? "").split("\n").filter((l) => l.trim());
  const rows = [];
  let damaged = null;
  let prev = ZERO_HASH;
  for (const [i, line] of raw.entries()) {
    let row = null;
    try {
      row = JSON.parse(line);
    } catch {
      /* below */
    }
    if (!row || row.prev !== prev) {
      damaged = `line ${i + 1} of exchange-ledger.jsonl does not follow from the one before it`;
      break;
    }
    rows.push(row);
    prev = sha256(line);
  }
  let seal = null;
  try {
    seal = JSON.parse(sealText);
  } catch {
    /* below */
  }
  // One line past the seal is a run that stopped between the two writes.
  const sealed = seal && Number.isInteger(seal.lines) && seal.lines >= 1 && raw.length - seal.lines >= 0 && raw.length - seal.lines <= 1 && sha256(raw[seal.lines - 1] ?? "") === seal.head;
  if (!damaged && !sealed && !(sealText === null && raw.length === 1)) damaged = "exchange-ledger.jsonl and exchange-seal.json do not agree";
  return { rows, raw, damaged };
}

/** Append one row. Call under withExchangeLock. */
export function appendExchange(row) {
  const { raw, damaged } = readExchangeLedger();
  if (damaged) throw new Error(`the exchange record is damaged (${damaged}); nothing was written`);
  ensureHome();
  const full = { t: new Date().toISOString(), ...row, prev: raw.length ? sha256(raw[raw.length - 1]) : ZERO_HASH };
  const line = JSON.stringify(full);
  fs.appendFileSync(exchangePaths.ledger(), `${line}\n`, { mode: 0o600 });
  writePrivate(exchangePaths.seal(), `${JSON.stringify({ lines: raw.length + 1, head: sha256(line) })}\n`, { atomic: true });
  return full;
}

/** Keep a damaged record under another name, so a new one can start. Only on the owner's approval (see `exchange enable`). */
export function setAsideDamaged() {
  const suffix = `damaged-${Date.now()}`;
  for (const path of [exchangePaths.ledger(), exchangePaths.seal()]) if (fs.existsSync(path)) fs.renameSync(path, `${path}.${suffix}`);
}

/** The limits in force and the ones waiting: { active, pending }. Each is { per_order_usd, per_day_usd, products } or null. */
export function settingsFrom(rows, now = Date.now()) {
  let active = null;
  let pending = null;
  const promote = (at) => {
    if (pending && Date.parse(pending.effective_at) <= at) {
      active = pending.limits;
      pending = null;
    }
  };
  for (const r of rows) {
    promote(Date.parse(r.t));
    if (r.kind === "raise") pending = { limits: r.limits, effective_at: r.effective_at };
    else if (r.kind === "lower") [active, pending] = [r.limits, null];
    else if (r.kind === "disable") [active, pending] = [null, null];
  }
  promote(now);
  return { active, pending };
}

/**
 * Every order of the record by client_order_id, its rows laid over one another. `fills` are the increases of what was paid or received,
 * each with the time it was first seen: that is at or after the fill itself, so an amount never leaves the 24 hours early.
 */
export function ordersFrom(rows) {
  const orders = new Map();
  for (const { prev, kind, t, ...row } of rows) {
    if (kind === "order") orders.set(row.client_order_id, { ...row, created_at: t, updated_at: t, fills: [] });
    if (kind !== "update") continue;
    const o = orders.get(row.client_order_id);
    if (!o) continue;
    const spent = (x) => (dec(x.filled_value) ?? 0n) + (dec(x.total_fees) ?? 0n);
    const before = spent(o);
    Object.assign(o, row, { updated_at: t });
    if (spent(o) > before) o.fills.push({ t, usd: str(spent(o) - before) });
  }
  return orders;
}

/** What an order still sets aside: the unfilled part at the price it was counted at, and the same part of the fee. */
export function reserved(o) {
  if (CLOSED.includes(o.status)) return 0n;
  const size = dec(o.base_size) ?? 0n;
  const unfilled = max(0n, size - (dec(o.filled_size) ?? 0n));
  if (!size || !unfilled) return 0n;
  const share = (amount) => floorTo((amount * unfilled) / size, 1n);
  return mulUp(unfilled, dec(o.ref_price) ?? 0n) + share(dec(o.fee_usd) ?? 0n);
}

/** The rolling 24 hours in dollars: filled (fees included), still set aside, and their sum. Orders that are open or unknown count at any age. */
export function dayUse(orders, now = Date.now()) {
  const list = [...orders.values()];
  const filled = sum(list.flatMap((o) => o.fills.filter((f) => Date.parse(f.t) > now - DAY_MS).map((f) => dec(f.usd) ?? 0n)));
  const held = sum(list.map(reserved));
  return { filled, held, total: filled + held };
}
