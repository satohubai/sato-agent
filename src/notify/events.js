// What an alert may say. Every event is built from an allow-list of fields, so nothing a server, a token name or an error message
// said can carry a key, an approval code or a response body into an alert. Addresses and amounts are fine.

import { getChain, isKnownChain, explorerTx } from "../chains.js";
import { VALUE_KINDS } from "../ledger.js";
import { clean } from "../text.js";

/** The ledger kinds that are spends (src/ledger.js keeps the same list to itself). */
export const SPEND_KINDS = Object.freeze([...VALUE_KINDS, "register", "register_sent", "register_uri", "set_agent_wallet"]);

export const EVENT_TYPES = Object.freeze({
  spend_completed: "Spend completed",
  spend_failed: "Spend failed",
  spend_refused: "Spend refused",
  needs_owner: "Needs the owner",
  spend_unknown: "Outcome unknown (held)",
  raise_scheduled: "Limit raise scheduled", // no longer sent (a raise does not wait); kept so a channel set up with it still reads
  raise_effective: "Limit raise in effect",
  stopped: "Stopped",
  resumed: "Resumed",
  automation_ran: "Automation rule ran",
  automation_refused: "Automation rule refused",
  automation_disabled: "Automation rule disabled",
  sale_settled: "Sale settled",
  exchange_order_placed: "Exchange order placed",
  exchange_order_filled: "Exchange order filled",
  exchange_order_cancelled: "Exchange order cancelled",
  extension_granted: "Extension tools granted or changed",
  extension_disabled_changed: "Extension turned off or stopped",
  low_balance: "Low balance",
  daily_summary: "Daily summary",
});

export const DEFAULT_EVENTS = Object.freeze(Object.keys(EVENT_TYPES).filter((t) => t !== "daily_summary" && t !== "automation_ran"));

// The only fields an event may hold, each a short string or a finite number.
const FIELDS = [
  "kind", "cmd", "chain", "to_chain", "amount", "asset", "to_asset", "usd", "to", "token", "market", "side", "size", "avg_price", "tx", "explorer",
  "rule", "rules", "status", "change", "part", "effective_at", "expires_at", "since", "approval_ref", "rule_id", "payer", "balance", "floor", "symbol",
  "what", "next", "spends", "refusals", "open_items", "day", "venue", "order_id", "limit_price", "filled_size", "fee",
];

/** A link or URL is kept as its origin only: a path or query can carry a token. */
export function originOnly(value) {
  const s = String(value);
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return s;
  try {
    return new URL(s).origin;
  } catch {
    return "(a URL)";
  }
}

const scalar = (v) => {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "string") return clean(v, 160);
  return undefined;
};

/** A refusal as an alert may say it: the rule's id and its numbers. Never its message, which can quote a server. */
export function ruleOf(r) {
  const out = { rule: clean(r?.rule ?? "unknown", 60) };
  for (const k of ["limit", "observed"]) {
    const v = r?.[k];
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
  }
  return out;
}

export function safeData(data) {
  const out = {};
  for (const key of FIELDS) {
    const v = data?.[key];
    if (v === undefined || v === null || v === "") continue;
    if (key === "rules") {
      if (Array.isArray(v)) out.rules = v.slice(0, 10).map(ruleOf);
      continue;
    }
    const s = scalar(v);
    if (s === undefined) continue;
    out[key] = key === "to" || key === "token" ? originOnly(s) : s;
  }
  return out;
}

/** The explorer link of a transaction on a chain the kit knows, built here: a link a row holds is not repeated. */
export function txLink(chain, tx) {
  if (!tx || !isKnownChain(chain)) return undefined;
  try {
    return explorerTx(chain, tx);
  } catch {
    return undefined;
  }
}

export const chainLabel = (chain) => (isKnownChain(chain) ? getChain(chain).label : chain);

export function event({ id, type, ts, data }) {
  if (!Object.hasOwn(EVENT_TYPES, type) && type !== "test") throw new Error(`unknown event type ${type}`);
  return { id: clean(id, 160), ts: ts ?? new Date().toISOString(), type, data: safeData(data) };
}

/** The event as a few lines of plain text (Telegram, and `notify log`). */
export function eventText(e) {
  const lines = [`Sato Agent: ${EVENT_TYPES[e.type] ?? "Test alert"}`];
  for (const [k, v] of Object.entries(e.data ?? {})) {
    if (k === "rules") lines.push(`rules: ${v.map((r) => [r.rule, r.limit === undefined ? null : `limit ${r.limit}`, r.observed === undefined ? null : `observed ${r.observed}`].filter(Boolean).join(" ")).join("; ")}`);
    else lines.push(`${k}: ${v}`);
  }
  lines.push(`at ${e.ts}`, `event ${e.id}`);
  return lines.join("\n").slice(0, 4000);
}
