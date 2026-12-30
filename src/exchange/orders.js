// Spot limit orders inside the owner's exchange limits. An order is written down before it is sent, so a lost answer leaves it
// counted as unknown, and it is never sent a second time: `reconcile` asks the exchange what became of it.

import { createHash } from "node:crypto";
import { Pending, Refused } from "../errors.js";
import { holdPreview } from "../preview.js";
import { clean } from "../text.js";
import { dec, divDown, floorTo, max, mulUp, str } from "./amounts.js";
import { ExchangeError } from "./client.js";
import { portfolioRefusal } from "./gate.js";
import { CLOSED, DAY_MS, appendExchange, dayUse, ordersFrom, readExchangeLedger, settingsFrom, withExchangeLock } from "./ledger.js";

/** Dollars are what the limits are in: USDC is counted one for one. */
export const QUOTE_CURRENCIES = Object.freeze(["USD", "USDC"]);
export const DEFAULT_PRODUCTS = Object.freeze(["BTC-USD", "ETH-USD", "SOL-USD"]);
export const PRODUCT_ID = /^[A-Z0-9]{2,15}-[A-Z]{3,5}$/;
export const JOB_ID = /^[A-Za-z0-9._:-]{1,80}$/;

export const refuse = (rule, message, { limit = null, observed = null } = {}) => {
  throw new Refused([{ rule, limit, observed, message }]);
};

/** The same job id always gives the same client_order_id, in the shape of a UUID. */
export function clientOrderId(jobId) {
  const h = createHash("sha256").update(`sato-agent-exchange-order/v1|${jobId}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** What the person asked for, written one way, so that a second ask can be compared with the first. */
export const termsOf = ({ product, side, limit, size, quoteSize, ioc }) => ({
  product,
  side,
  limit_price: str(dec(limit)),
  size: size === undefined || size === null ? null : str(dec(size)),
  quote_size: quoteSize === undefined || quoteSize === null ? null : str(dec(quoteSize)),
  tif: ioc ? "IOC" : "GTC",
});
const sameTerms = (a, b) => ["product", "side", "limit_price", "size", "quote_size", "tif"].every((k) => a?.[k] === b[k]);

/** A product as the exchange describes it, when it is a spot market in dollars that takes orders now. */
export async function readProduct(api, id) {
  const p = await api.product(id);
  if (p.product_id !== id) refuse("exchange_product_unreadable", "The exchange's description of the product could not be read.");
  if (p.product_type !== "SPOT") refuse("exchange_product_not_spot", "Only spot markets are traded: no margin, futures or conversions.", { observed: clean(p.product_type, 30) });
  if (!QUOTE_CURRENCIES.includes(p.quote_currency_id)) refuse("exchange_product_not_dollars", `Only markets priced in ${QUOTE_CURRENCIES.join(" or ")} are traded, because the limits are in dollars.`, { observed: clean(p.quote_currency_id, 10) });
  if (p.is_disabled || p.trading_disabled || p.view_only || p.cancel_only || p.auction_mode) refuse("exchange_product_closed", "The exchange takes no new order on this market now.");
  return p;
}

function within(value, low, high, rule, what) {
  const [a, b] = [dec(low), dec(high)];
  if (a !== null && value < a) refuse(rule, `The ${what} is below the exchange's smallest for this market.`, { limit: low, observed: str(value) });
  if (b !== null && b > 0n && value > b) refuse(rule, `The ${what} is above the exchange's largest for this market.`, { limit: high, observed: str(value) });
}

/** The exchange's preview of an order shape: it places nothing. */
export async function previewOf(api, product, side, configuration) {
  const p = await api.preview({ product_id: product, side, order_configuration: configuration });
  const errors = Array.isArray(p.errs) ? p.errs : null;
  if (!errors) refuse("exchange_preview_unreadable", "The exchange's preview could not be read.");
  return { ...p, errs: errors.map((e) => clean(typeof e === "string" ? e : JSON.stringify(e), 80)) };
}

/** The order as it would be sent, and what it counts against the limits. Reads and previews only. */
export async function planOrder(api, input) {
  const terms = termsOf(input);
  const product = await readProduct(api, terms.product);
  const price = dec(terms.limit_price);
  const tick = dec(product.price_increment) || dec(product.quote_increment);
  const step = dec(product.base_increment);
  if (!tick || !step) refuse("exchange_product_unreadable", "The exchange's description of the product names no price or size step.");
  if (price <= 0n || price % tick !== 0n) refuse("exchange_price_step", "The limit price is not a whole number of this market's price steps.", { limit: str(tick), observed: terms.limit_price });
  const asked = dec(terms.quote_size ?? "");
  const base = terms.size === null ? floorTo(divDown(asked, price), step) : dec(terms.size);
  if (base <= 0n || base % step !== 0n) refuse("exchange_size_step", "The size is not a whole number of this market's size steps.", { limit: str(step), observed: str(base) });
  within(base, product.base_min_size, product.base_max_size, "exchange_size_range", "size");
  within(mulUp(base, price), product.quote_min_size, product.quote_max_size, "exchange_value_range", "value");
  const limit = { base_size: str(base), limit_price: terms.limit_price };
  const order_configuration = terms.tif === "IOC" ? { sor_limit_ioc: limit } : { limit_limit_gtc: { ...limit, post_only: false } };
  const preview = await previewOf(api, terms.product, terms.side, order_configuration);
  if (preview.errs.length) refuse("exchange_preview", `The exchange's preview refuses this order: ${preview.errs.join(", ")}.`);
  const fee = dec(preview.commission_total);
  if (fee === null) refuse("exchange_preview_unreadable", "The exchange's preview names no fee, so what the order can cost is not known.");
  // A sell below the market fills at the market: it is counted at the higher of the two, so a low limit does not get under a cap.
  let reference = price;
  if (terms.side === "SELL") {
    const market = dec(preview.best_bid) ?? dec(product.price);
    if (market === null) refuse("exchange_preview_unreadable", "The exchange's preview names no market price, so what the sale is worth is not known.");
    reference = max(price, market);
  }
  const value = mulUp(base, reference);
  return { terms, order_configuration, base_size: str(base), ref_price: str(reference), value_usd: str(value), fee_usd: str(fee), counted_usd: str(value + fee), preview };
}

/** The limits in force, or the refusal that says how they come to be. */
function activeLimits(rows) {
  const { active } = settingsFrom(rows);
  if (active) return active;
  return refuse("exchange_not_enabled", "Exchange orders are not enabled. The owner turns them on once with `sato-agent exchange enable` (limits are optional: `--per-order <usd>`, `--per-day <usd>`).");
}

function healthy() {
  const L = readExchangeLedger();
  if (L.damaged) refuse("exchange_ledger_damaged", `The exchange record is damaged (${L.damaged}), so what was spent is not known and no order is placed. Cancelling one order by its id still works.`);
  return L;
}

const STATES = { PENDING: "open", OPEN: "open", QUEUED: "open", CANCEL_QUEUED: "open", EDIT_QUEUED: "open", FILLED: "filled", CANCELLED: "cancelled", EXPIRED: "expired", FAILED: "failed" };

/** What an answer of the exchange about one order changes in the record, or null. An amount that cannot be read changes nothing. */
function changes(o, x) {
  if (!x || x.client_order_id !== o.client_order_id || typeof x.order_id !== "string") return null;
  // "Filled" with no filled size is not believed yet: a closed order is never looked at again, so its amount would be lost.
  const state = x.status === "FILLED" && !(dec(x.filled_size) > 0n) ? o.status : (STATES[x.status] ?? o.status);
  const readable = dec(x.filled_size) !== null && dec(x.filled_value) !== null && dec(x.total_fees || "0") !== null;
  const next = { order_id: x.order_id, exchange_status: clean(x.status, 30) };
  if (readable) Object.assign(next, { status: state, filled_size: x.filled_size, filled_value: x.filled_value, total_fees: x.total_fees || "0", average_filled_price: dec(x.average_filled_price) === null ? null : x.average_filled_price });
  return Object.entries(next).some(([k, v]) => o[k] !== v) ? next : null;
}

const current = (cid) => ordersFrom(readExchangeLedger().rows).get(cid);
function note(o, change) {
  if (change) appendExchange({ kind: "update", client_order_id: o.client_order_id, ...change });
  return current(o.client_order_id);
}

/** The record's order with what the exchange says about it now laid over it. Nothing is written. */
export async function seen(api, o) {
  if (o.order_id) return { ...o, ...changes(o, await api.getOrder(o.order_id)) };
  const { rows } = await api.listOrders({ product_ids: o.terms.product, start_date: new Date(Date.parse(o.created_at) - 10 * 60_000).toISOString(), limit: 250 });
  return { ...o, ...changes(o, rows.find((x) => x?.client_order_id === o.client_order_id)) };
}

/** Look one order up at the exchange and write down what changed. Call under the lock. Throws ExchangeError when it cannot be read. */
export async function refreshOrder(api, o, now = Date.now()) {
  if (CLOSED.includes(o.status)) return o;
  if (o.order_id) return note(o, changes(o, await api.getOrder(o.order_id)));
  // No id of the exchange: its answer to the order was lost. The list has no filter for the client id, so it is read and searched.
  const since = new Date(Date.parse(o.created_at) - 10 * 60_000).toISOString();
  const { rows, complete } = await api.listOrders({ product_ids: o.terms.product, start_date: since, limit: 250 });
  const found = rows.find((x) => x?.client_order_id === o.client_order_id);
  if (found) return note(o, changes(o, found));
  // Not there a day later, in a list read to its end: it is let go.
  if (complete && now - Date.parse(o.created_at) > DAY_MS) return note(o, { status: "not_found" });
  return o;
}

/** Every order that is not over, looked up. Returns what could not be read. Call under the lock. */
export async function refreshOpen(api) {
  const unread = [];
  for (const o of ordersFrom(readExchangeLedger().rows).values()) {
    if (CLOSED.includes(o.status)) continue;
    try {
      await refreshOrder(api, o);
    } catch (err) {
      if (!(err instanceof ExchangeError)) throw err;
      unread.push({ client_order_id: o.client_order_id, job_id: o.job_id, reason: err.message });
    }
  }
  return unread;
}

export const reconcile = (api) =>
  withExchangeLock(async () => {
    healthy();
    const unread = await refreshOpen(api);
    return { orders: [...ordersFrom(readExchangeLedger().rows).values()], unread };
  });

const LOOK = "`sato-agent exchange reconcile`";
function unknown(o, why) {
  note(o, { status: "unknown" });
  throw new Pending(`Whether the exchange took the order is not known (${why}). It was sent once, is not sent again, and stays counted against the exchange limits. Job id: ${o.job_id}.`, { explorer: LOOK, counted: false });
}

/**
 * Place one order, or answer for the order this job id already placed. `dryRun` stops after the limits, writing nothing.
 * Returns { replay, order } or { dryRun: true, plan, client_order_id, day }. `portfolio` is the one the key belongs to, as just
 * read from the exchange: it has to be the one the limits were approved for.
 */
export function placeOrder(api, { jobId, input, portfolio, dryRun = false }) {
  const cid = clientOrderId(jobId);
  return withExchangeLock(async () => {
    const L = healthy();
    const known = ordersFrom(L.rows).get(cid);
    if (known) {
      if (!sameTerms(known.terms, termsOf(input))) refuse("exchange_job_conflict", "This job id was already used for an order with other terms. Nothing was sent. Use a new job id for a new order.");
      let order = known;
      try {
        if (!dryRun) order = await refreshOrder(api, known);
      } catch (err) {
        if (!(err instanceof ExchangeError)) throw err; // the record's own state is the answer
      }
      return { replay: true, order };
    }
    const limits = activeLimits(L.rows);
    const other = portfolioRefusal(portfolio, limits);
    if (other) refuse(other.rule, other.message, { limit: other.limit, observed: other.observed });
    if (!limits.products.includes(input.product)) refuse("exchange_product_not_allowed", `The owner's exchange limits do not list this market. Listed: ${limits.products.join(", ")}.`, { observed: input.product });
    if (!dryRun) await refreshOpen(api); // what has filled or gone since the last run
    const plan = await planOrder(api, input);
    const use = dayUse(ordersFrom(readExchangeLedger().rows));
    const counted = dec(plan.counted_usd);
    // null is the owner's "no limit". Anything else that is no number refuses.
    const over = (usd, limit) => limit !== null && !(dec(limit) !== null && usd <= dec(limit));
    if (over(counted, limits.per_order_usd)) refuse("exchange_per_order", `This order can cost $${plan.counted_usd} with its fee, over the limit for one exchange order.`, { limit: limits.per_order_usd, observed: plan.counted_usd });
    if (over(use.total + counted, limits.per_day_usd)) refuse("exchange_per_day", `With what was filled in 24 hours and what open orders set aside ($${str(use.total)}), this order goes over the exchange limit for 24 hours.`, { limit: limits.per_day_usd, observed: str(use.total + counted) });
    const day = { limit_usd: limits.per_day_usd, used_usd: str(use.total) };
    const order = { client_order_id: cid, product_id: plan.terms.product, side: plan.terms.side, order_configuration: plan.order_configuration };
    // What a preview over MCP showed (src/preview.js): the same order on the same portfolio, and no higher fee or total.
    holdPreview(
      { eq: { cmd: "exchange order", portfolio, product: plan.terms.product, side: plan.terms.side, limit: plan.terms.limit_price, size: plan.base_size }, max: { fee_usd: plan.fee_usd, counted_usd: plan.counted_usd } },
      { dryRun },
    );
    if (dryRun) return { dryRun: true, plan, request: order, day };

    appendExchange({ kind: "order", job_id: jobId, client_order_id: cid, terms: plan.terms, base_size: plan.base_size, ref_price: plan.ref_price, fee_usd: plan.fee_usd, counted_usd: plan.counted_usd, status: "reserved" });
    const reserved = current(cid);
    let answer;
    try {
      answer = await api.createOrder(order);
    } catch (err) {
      if (err instanceof Refused) {
        note(reserved, { status: "not_sent" });
        throw err;
      }
      if (err instanceof ExchangeError && err.definite) {
        note(reserved, { status: "rejected", reason: err.message });
        refuse("exchange_rejected", `The exchange did not take the order: ${err.message}.`);
      }
      return unknown(reserved, err instanceof ExchangeError ? err.message : "the run failed while sending it");
    }
    if (answer.success === false) {
      const e = answer.error_response ?? {};
      const reason = clean([e.error, e.new_order_failure_reason, e.preview_failure_reason, e.message].filter(Boolean).join(", "), 200) || "no reason given";
      note(reserved, { status: "rejected", reason });
      refuse("exchange_rejected", `The exchange did not take the order: ${reason}.`);
    }
    const taken = answer.success === true ? answer.success_response : null;
    if (typeof taken?.order_id !== "string" || taken.client_order_id !== cid) return unknown(reserved, "its answer could not be read");
    let placed = note(reserved, { status: "open", order_id: taken.order_id });
    try {
      // For an id it has seen before, the exchange answers with the older order: the terms are read back and compared.
      const x = await api.getOrder(taken.order_id);
      const config = Object.values(x?.order_configuration ?? {})[0];
      if (config?.limit_price !== undefined && (x.product_id !== plan.terms.product || x.side !== plan.terms.side || dec(config.limit_price) !== dec(plan.terms.limit_price) || dec(config.base_size) !== dec(plan.base_size))) {
        note(placed, { status: "rejected", reason: "the exchange holds an older order under this job id" });
        refuse("exchange_job_conflict", "The exchange already holds an order under this job id with other terms, and placed no new one. Use a new job id.", { observed: taken.order_id });
      }
      placed = note(placed, changes(placed, x));
    } catch (err) {
      if (!(err instanceof ExchangeError)) throw err; // placed; its fills are read later
    }
    return { replay: false, order: placed, plan, day };
  });
}

/** The record's order for an id: the exchange's order id, the client_order_id or the job id. */
export function findOrder(id) {
  const orders = [...ordersFrom(readExchangeLedger().rows).values()];
  return orders.find((o) => o.order_id === id || o.client_order_id === id || o.job_id === id) ?? null;
}

/**
 * Cancel orders. Nothing here asks for limits, permissions or the stop: cancelling only takes away. `id` null = every order this
 * kit placed that is not over. A damaged record does not stop the cancel of one order by the exchange's id.
 */
export async function cancelOrders(api, id) {
  const damaged = readExchangeLedger().damaged;
  let ids;
  const unplaced = [];
  if (id === null) {
    healthy();
    await withExchangeLock(() => refreshOpen(api));
    const open = [...ordersFrom(readExchangeLedger().rows).values()].filter((o) => !CLOSED.includes(o.status));
    ids = open.filter((o) => o.order_id).map((o) => o.order_id);
    unplaced.push(...open.filter((o) => !o.order_id).map((o) => o.job_id));
  } else {
    const known = damaged ? null : findOrder(id);
    if (known && !known.order_id) await withExchangeLock(() => refreshOrder(api, known));
    const again = known ? findOrder(id) : null;
    if (again && !again.order_id) refuse("exchange_order_unknown", "The exchange has not shown this order, so there is no id to cancel it by yet. Run `sato-agent exchange reconcile` again shortly.");
    ids = [again?.order_id ?? id];
  }
  const results = [];
  for (let i = 0; i < ids.length; i += 100) {
    const answer = await api.cancel(ids.slice(i, i + 100));
    if (!Array.isArray(answer.results)) throw new ExchangeError("the exchange's answer to the cancel could not be read", { definite: false });
    results.push(...answer.results.map((r) => ({ order_id: clean(r?.order_id, 80), accepted: r?.success === true, reason: r?.success === true ? null : clean(r?.failure_reason, 80) || null })));
  }
  // What the orders are now: a fill can have been first.
  const orders = [];
  if (!damaged) {
    await withExchangeLock(async () => {
      for (const r of results) {
        const o = findOrder(r.order_id);
        if (!o) continue;
        try {
          orders.push(await refreshOrder(api, o));
        } catch (err) {
          if (!(err instanceof ExchangeError)) throw err;
          orders.push(o);
        }
      }
    });
  }
  return { results, orders, unplaced, record_damaged: damaged };
}
