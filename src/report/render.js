// The report as text, markdown or one static HTML page. All three come from one list of blocks, and every value in a block is
// treated as untrusted: a token name or memo from the ledger can hold anything.

import { notCounted } from "../ledger.js";
import { isPractice } from "../store.js";
import { clean } from "../text.js";

const na = (v) => (v === null || v === undefined || v === "" ? "unknown" : String(v));
const usd = (v) => (v === null || v === undefined ? "unknown" : `$${v}`);
/** A cap that was read: null means the owner set none. */
const cap = (v) => (v === null || v === undefined ? "no limit" : `$${v}`);
const none = (v) => (v === null || v === undefined ? "-" : String(v));

/** [{ title, lines?: [string], head?: [string], rows?: [[value]] }] */
export function blocks(r) {
  const out = [];
  const list = (title, lines) => out.push({ title, lines });
  const table = (title, head, rows, empty) => out.push(rows.length ? { title, head, rows } : { title, lines: [empty] });

  list("Needs you", r.open_items.length ? r.open_items : ["Nothing open was found in what could be read."]);
  list("Wallet", r.wallet ? [`EVM address: ${r.wallet.evm}`, `Solana address: ${r.wallet.solana}`] : ["Addresses: unknown"]);

  if (r.balances) {
    table(`Balances, read ${r.balances.read_at}`, ["Chain", "Gas", "Stablecoins", "Other tokens"], r.balances.chains.map((c) => (c.status !== "read"
      ? [c.label, "unknown", "unknown", c.reason ?? "not read"]
      : [c.label, c.gas ? `${na(c.gas.amount)} ${c.gas.symbol}` : "unknown", c.stablecoins.map((t) => `${na(t.amount)} ${t.symbol}`).join(", ") || "-", c.tokens.map((t) => `${na(t.amount)} ${t.symbol}`).join(", ") || "-"])), "No chain was read.");
    const total = r.balances.stablecoins_total;
    if (total) list("Stablecoins, all chains read", [`${total.label}: ${na(total.amount)}${total.reason ? ` (${total.reason})` : ""}`]);
  } else list("Balances", ["Balances: unknown (not read)"]);

  const s = r.spending;
  const known = s && s.limits_set !== null && s.limits_set !== undefined;
  const limit = known ? cap : usd;
  list("Limits", s ? [
    `Limits set: ${s.limits_set === null || s.limits_set === undefined ? "unknown" : s.limits_set ? "yes" : "no"}`,
    `Per transaction: ${limit(s.max_usd_per_tx)}`,
    `Per 24 hours: ${limit(s.max_usd_per_day)}; used ${usd(s.used_24h_usd)}${s.unpriced_24h ? ` ${notCounted(s.unpriced_24h)}` : ""}${s.max_usd_per_day === null && known ? "" : `, left ${usd(s.remaining_24h_usd)}`}`,
  ] : ["Limits: unknown (not read)"]);

  table("What the agent did, by chain and kind", ["Chain", "Kind", "Outcome", "Count", "USD", "With no price"], r.by_chain_kind.map((g) => [g.chain, g.kind, g.outcome, g.count, usd(g.usd), g.usd_unknown]), "No spend was recorded in this window.");
  table("Each spend", ["Time", "Kind", "Chain", "Amount", "To", "USD", "Status", "Transaction"], r.actions.map((a) => [a.time, a.kind, na(a.chain), [a.amount, a.asset, a.to_asset ? `to ${a.to_asset}` : null].filter(Boolean).join(" ") || "-", none(a.to), usd(a.usd), na(a.status), none(a.explorer ?? a.tx)]), "None.");
  table("Refused", ["Rule", "Times", "Last"], r.refusals.by_rule.map((x) => [x.rule, x.count, x.last]), "No refusal is in the alert log for this window. Refusals are kept from the version that added this log.");
  table("Pending or held", ["Since", "Kind", "Chain", "Status", "USD"], r.held.map((h) => [h.since, h.kind, na(h.chain), h.status, usd(h.usd)]), "Nothing is pending in the ledger.");
  table("Purchases and deliveries (all in the ledger)", ["What", "USD", "State"], r.purchases.map((p) => [p.title ?? p.job, usd(p.usd), p.state.replaceAll("_", " ")]), "None.");
  table("Perps orders", ["Time", "Network", "Market", "Side", "Size", "Average price", "Status"], r.perps.orders.map((o) => [o.time, na(o.network), na(o.market), na(o.side), na(o.size), none(o.avg_price), na(o.status)]), "None.");
  if (r.perps.account) list("Perps account", [`${r.perps.account.network}: ${na(r.perps.account.status)}; account value ${na(r.perps.account.account_value)}`]);
  if (r.sales) table("Sales", ["Time", "Chain", "Amount", "Status", "Transaction"], r.sales.map((x) => [x.ts, na(x.chain), `${x.amount} ${x.asset}`, x.status, none(x.tx)]), "None.");
  if (r.automation) table(`Automation runs (${r.automation.total} in this window, last 50 shown)`, ["Time", "Rule", "Ended", "USD"], r.automation.runs.map((x) => [x.time, na(x.rule), x.state, none(x.usd)]), "None.");

  const x = r.exchange_account;
  if (x) {
    list(`Exchange (${x.venue}), apart from the onchain figures and never added to them`, [
      ...(x.damaged ? [`The record is damaged: ${x.damaged}`] : []),
      x.limits ? `Limits: per order ${cap(x.limits.per_order_usd)}, per 24 hours ${cap(x.limits.per_day_usd)}` : "Limits: none in force",
      `Filled in 24 hours (exchange fees included): ${usd(x.filled_24h_usd)}; set aside for open orders: ${usd(x.set_aside_usd)}`,
      "Statuses are as the kit last recorded them.",
    ]);
    table(`Exchange orders (${x.total}: open ones and those of this window, last 50 shown)`, ["Time", "Market", "Side", "Size", "Limit price", "Status", "Filled", "Filled USD", "Exchange fee"], x.orders.map((o) => [o.time, na(o.market), na(o.side), na(o.size), na(o.limit_price), na(o.status), na(o.filled_size), usd(o.filled_value_usd), usd(o.exchange_fees_usd)]), "None.");
  }

  table("Fees on swaps, bridges and perps that went through (estimate: recorded rate times recorded size)", ["Time", "Chain", "Kind", "Sato Hub rate (bps)", "Estimate", "Other fee recorded"], r.fees.rows.map((f) => [f.time, na(f.chain), f.kind, na(f.sato_fee_bps), usd(f.sato_fee_estimate_usd), none(f.other_fee)]), "None.");
  const feeLines = r.fees.by_chain.map((c) => `${c.chain}: about ${usd(c.estimate_usd)} in Sato Hub fees over ${c.estimated} spends${c.not_estimated ? `; ${c.not_estimated} more could not be estimated` : ""}`);
  if (r.fees.rows_with_no_fee_recorded) feeLines.push(`${r.fees.rows_with_no_fee_recorded} of them have no Sato Hub fee rate on their ledger line, so this report cannot say what was charged on them.`);
  if (feeLines.length) list("Fees by chain", feeLines);
  if (r.notes.length) list("Could not be read", r.notes.map((n) => `${n.what}: ${n.reason}`));
  return out;
}

const heading = (r) => `${isPractice() ? "PRACTICE (simulated network, play money). " : ""}Sato Agent report, made ${r.generated_at}, covering ${r.since ? `from ${r.since}` : "everything in the ledger"}`;
const cell = (v) => clean(String(v), 400);

export function renderText(r) {
  const lines = [heading(r)];
  for (const b of blocks(r)) {
    lines.push("", cell(b.title));
    for (const l of b.lines ?? []) lines.push(`  ${cell(l)}`);
    if (b.head) {
      lines.push(`  ${b.head.join(" | ")}`);
      for (const row of b.rows) lines.push(`  ${row.map(cell).join(" | ")}`);
    }
  }
  return lines.join("\n") + "\n";
}

/** Markdown with every character that could start markup, a link, HTML or a table cell escaped. */
const md = (v) => cell(v).replace(/[\\`*_{}[\]()<>#+!|~&]/g, (c) => (c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === "&" ? "&amp;" : `\\${c}`)).replace(/(https?):/gi, "$1&#58;");

export function renderMd(r) {
  const lines = [`# ${md(heading(r))}`];
  for (const b of blocks(r)) {
    lines.push("", `## ${md(b.title)}`, "");
    for (const l of b.lines ?? []) lines.push(`- ${md(l)}`);
    if (b.head) {
      lines.push(`| ${b.head.map(md).join(" | ")} |`, `|${b.head.map(() => "---").join("|")}|`);
      for (const row of b.rows) lines.push(`| ${row.map(md).join(" | ")} |`);
    }
  }
  return lines.join("\n") + "\n";
}

const html = (v) => cell(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const CSS = "body{font:15px/1.45 system-ui,sans-serif;margin:2rem auto;max-width:70rem;padding:0 1rem;color:#111;background:#fff}h1{font-size:1.3rem}h2{font-size:1.05rem;margin-top:2rem}.wrap{overflow-x:auto}table{border-collapse:collapse;width:100%}th,td{border:1px solid #ccc;padding:.3rem .5rem;text-align:left;vertical-align:top;overflow-wrap:anywhere}th{background:#f2f2f2}@media(prefers-color-scheme:dark){body{color:#eee;background:#111}th{background:#222}th,td{border-color:#444}}";

/** One file, no script, no link and no request: the Content-Security-Policy line holds a browser to that. */
export function renderHtml(r) {
  const parts = [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    "<title>Sato Agent report</title>",
    `<style>${CSS}</style></head><body>`,
    `<h1>${html(heading(r))}</h1>`,
  ];
  for (const b of blocks(r)) {
    parts.push(`<h2>${html(b.title)}</h2>`);
    if (b.lines) parts.push(`<ul>${b.lines.map((l) => `<li>${html(l)}</li>`).join("")}</ul>`);
    if (b.head) parts.push(`<div class="wrap"><table><thead><tr>${b.head.map((h) => `<th>${html(h)}</th>`).join("")}</tr></thead><tbody>${b.rows.map((row) => `<tr>${row.map((v) => `<td>${html(v)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
  }
  parts.push("</body></html>");
  return parts.join("\n") + "\n";
}

export const RENDERERS = { text: renderText, md: renderMd, html: renderHtml };
