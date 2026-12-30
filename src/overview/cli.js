// `sato-agent overview [--chain <c>]`: the text of src/overview/read.js, or with --json its fields.

import { tradingKeyLine } from "../perps/agent-key.js";
import { chainKeys, isKnownChain, orList } from "../chains.js";
import { flags, limitText, out } from "../cli/io.js";
import { UsageError } from "../errors.js";
import { notCounted } from "../ledger.js";
import { signerLines } from "../signer-lines.js";
import { stopLine } from "../stop.js";
import { clean } from "../text.js";
import { readOverview } from "./read.js";

export async function main(command) {
  switch (command) {
    case "overview": {
      if (flags.chain !== undefined && !isKnownChain(flags.chain)) throw new UsageError(`--chain must be one of: ${orList(chainKeys())}`);
      const view = await readOverview({ chain: flags.chain ?? null });
      return out(overviewLines(view).join("\n"), view);
    }
  }
}

const price = (f) => (f.usd === null ? "USD unknown" : `$${f.usd}`);
const amount = (f) => `${f.amount ?? "?"} ${clean(f.symbol, 44)}`;

export function overviewLines(v) {
  const s = v.spending;
  const lines = [`Overview, read ${v.read_at}`];
  if (s.stopped) lines.push(`STOPPED: ${stopLine(s.stopped)}`);
  for (const p of s.frozen ?? []) lines.push(`FROZEN (${p.rule}): ${p.message}`);

  if (v.wallet?.key_store) lines.push(`Private keys, key_store: ${v.wallet.key_store}${v.wallet.key_store === "keychain" ? " (preview; the keychain must be unlocked for the agent to sign)" : ""}`);

  for (const k of v.trading_keys ?? []) lines.push(`Hyperliquid trading key, ${tradingKeyLine(k)}`);

  lines.push(...signerLines(v.signers));

  for (const c of v.chains) {
    lines.push(`${c.label}  ${c.address ?? "(no wallet)"}`);
    if (c.status !== "read") {
      lines.push(`  unread: ${c.reason}`);
      continue;
    }
    lines.push(`  gas: ${amount(c.native)} (${price(c.native)})`);
    for (const t of c.stablecoins) {
      if (t.amount_units === "0" && t.held === "0") continue;
      lines.push(`  ${amount(t)}: ${t.spendable ?? "?"} spendable${t.held && t.held !== "0" ? `, ${t.held} held by unfinished spends` : ""}${t.kit_spends_it ? "" : " (held only; limits do not cover it)"}`);
    }
    if (c.stablecoins.every((t) => t.amount_units === "0" && t.held === "0")) lines.push("  stablecoins: none");
    for (const t of c.tokens) if (t.amount_units !== "0") lines.push(`  ${amount(t)} ${t.address} (${price(t)})`);
  }
  const t = v.stablecoins_total;
  lines.push(`${t.label}: ${t.amount ?? `unknown (${t.reason})`}`);

  const plus = s.unpriced_24h ? ` ${notCounted(s.unpriced_24h)}` : "";
  if (s.limits_set === false) lines.push(`Limits: none set by the owner; used $${s.used_24h_usd ?? "?"} in 24 hours${plus}`);
  else if (s.limits_set === null) lines.push("Limits: could not be read");
  else lines.push(`Limits: per transaction ${limitText(s.max_usd_per_tx)}, per 24 hours ${limitText(s.max_usd_per_day)}; used $${s.used_24h_usd ?? "?"}${plus}${s.remaining_24h_usd === null ? "" : `, $${s.remaining_24h_usd} left`}`);
  for (const [name, list] of [["Reserved", s.reservations], ["Held, outcome not recorded", s.held]]) {
    for (const u of list ?? []) lines.push(`${name}: ${u.kind} ${clean(u.status, 30)} ${clean(u.chain ?? "", 20)} ${u.usd === null ? "no price" : `$${u.usd}`} since ${clean(u.first_ts, 40)}`);
  }

  const c = v.commitments;
  if (!c) lines.push("Commitments: the ledger could not be read");
  else {
    for (const a of c.allowances) lines.push(`Open approval: ${a.symbol ?? a.token} to ${a.spender} on ${a.chain}, ${a.amount_units === null ? "amount unknown" : `${a.amount_units} units`} (${a.source})${a.how_to_remove ? `. ${a.how_to_remove}` : ""}`);
    for (const b of c.bridges) lines.push(`Pending bridge: ${b.amount_in ?? "?"} ${b.asset_in ?? "?"} ${b.from_chain} -> ${b.to_chain}: ${b.status} (from ledger)`);
    for (const p of c.purchases.shown) lines.push(`Purchase: ${p.type} ${p.title ?? p.reference ?? ""} ${p.usd === null ? "" : `$${p.usd}`}: ${p.state} (from ledger; the seller was not asked)`);
    for (const x of c.x402_awaiting.shown) lines.push(`Paid request not collected: ${x.resource ?? x.to} $${x.usd ?? "?"}: payment ${x.payment}, delivery ${x.delivery}`);
    for (const [name, l] of [["purchases", c.purchases], ["paid requests", c.x402_awaiting]]) if (l.total > l.shown.length) lines.push(`(${l.total - l.shown.length} older ${name} not shown; see \`history\`)`);
    if (!c.allowances.length && !c.bridges.length && !c.purchases.total && !c.x402_awaiting.total) lines.push("Open commitments: none in the ledger");
    if (c.passport) lines.push(`Sato Passport ${c.passport.passport}: last recorded ${c.passport.last_recorded} at ${c.passport.at} (from ledger; Sato Hub was not asked)`);
  }

  const p = v.perps;
  if (!p.enabled) lines.push("Perps: turned off by the owner");
  else if (p.set_up === false) lines.push("Perps: not set up yet (`sato-agent perps setup`); Hyperliquid was not asked about this wallet");
  else {
    lines.push(`Perps, Hyperliquid ${p.network}: ${p.status === "read" ? "" : "partly unread; "}account value ${p.account_value === null ? "unknown" : `$${p.account_value}`}, margin used ${p.margin_used === null ? "unknown" : `$${p.margin_used}`}`);
    for (const x of p.positions ?? []) lines.push(`  position: ${clean(x.market, 20)} ${clean(x.size, 30)} entry ${clean(x.entry_px, 30)}`);
    for (const o of p.open_orders ?? []) lines.push(`  resting: ${clean(o.side, 8)} ${clean(o.size, 30)} ${clean(o.market, 20)} at ${clean(o.limit_px, 30)}`);
    for (const o of (p.kit_orders ?? []).filter((k) => ["reserved", "signed", "pending"].includes(k.status))) lines.push(`  unresolved order: ${clean(o.side, 8)} ${clean(o.size, 30)} ${clean(o.market, 20)}: ${o.status}`);
  }
  for (const n of v.notes) lines.push(`Not read: ${n.what}: ${n.reason}`);
  return lines;
}
