// What the key may do, read back from the exchange before every order. An order is placed only when the exchange says, in so many
// words, that the key can view and trade and cannot move funds, and that it belongs to the portfolio the owner named.

import { clean } from "../text.js";
import { ENV } from "./credentials.js";

const yesNo = (v) => (typeof v === "boolean" ? v : null);
const text = (v) => (typeof v === "string" && v ? clean(v, 80) : null);

/** The fields of GET /api/v3/brokerage/key_permissions. A field that is not there, or is not of its type, is null: not known. */
export function permissionReading(doc) {
  return {
    can_view: yesNo(doc?.can_view),
    can_trade: yesNo(doc?.can_trade),
    can_transfer: yesNo(doc?.can_transfer),
    portfolio_uuid: text(doc?.portfolio_uuid),
    portfolio_type: text(doc?.portfolio_type),
  };
}

/**
 * The owner approved the exchange limits for one portfolio, and it is stored with them: another key, with the variable changed
 * to match it, does not get them. Null when the key's portfolio is that one.
 */
export function portfolioRefusal(portfolio, limits) {
  const approved = limits?.portfolio?.toLowerCase();
  if (approved && approved === portfolio?.toLowerCase()) return null;
  const message = approved
    ? "The exchange limits were approved for another portfolio than the one this key belongs to. To trade this one, run `sato-agent exchange enable` again."
    : "The exchange limits do not say which portfolio they were approved for. Run `sato-agent exchange enable` again.";
  return { rule: "exchange_portfolio_not_approved", limit: approved ?? null, observed: portfolio ?? null, message };
}

/** Why no order can be placed with this key, [] when one can. `reading` null: the permissions could not be read. */
export function tradeRefusals(reading, env = process.env) {
  const no = (rule, message, observed = null) => ({ rule, limit: null, observed, message });
  if (!reading) return [no("exchange_permissions_unreadable", "The key's permissions could not be read from the exchange, so no order is placed.")];
  const out = [];
  if (reading.can_view !== true || reading.can_trade !== true) out.push(no("exchange_key_cannot_trade", "The exchange does not say this key can view and trade."));
  if (reading.can_transfer !== false) {
    out.push(no("exchange_key_can_transfer", reading.can_transfer ? "This key can deposit and withdraw. The kit places no order with such a key: create one with view and trade only." : "The exchange did not say that this key cannot move funds, so no order is placed with it.", reading.can_transfer));
  }
  const named = env[ENV.portfolio]?.trim();
  if (!named) out.push(no("exchange_portfolio_not_named", `The owner has not named the portfolio: set ${ENV.portfolio} to its UUID.`));
  else if (reading.portfolio_uuid?.toLowerCase() !== named.toLowerCase()) out.push(no("exchange_portfolio_mismatch", `This key belongs to another portfolio than the one ${ENV.portfolio} names.`, reading.portfolio_uuid));
  if (reading.portfolio_type === "INTX") out.push(no("exchange_portfolio_derivatives", "This is an international derivatives portfolio. The kit trades spot only.", "INTX"));
  return out;
}
