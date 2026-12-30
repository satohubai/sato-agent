// `sato-agent exchange ...`: spot limit orders on the owner's own exchange account (Coinbase Advanced Trade), inside limits the
// owner sets once. The account is an order service, not a signer: no wallet key is read here. How it works: docs/exchange.md.

import { randomUUID } from "node:crypto";
import { PlainError, UsageError, unknownOutcome } from "../errors.js";
import { readStop } from "../stop.js";
import { clean } from "../text.js";
import { dec, str } from "../exchange/amounts.js";
import { ExchangeError, exchangeClient } from "../exchange/client.js";
import { ENV, configured, credentials } from "../exchange/credentials.js";
import { permissionReading, portfolioRefusal, tradeRefusals } from "../exchange/gate.js";
import { CLOSED, appendExchange, dayUse, ordersFrom, readExchangeLedger, reserved, setAsideDamaged, settingsFrom, withExchangeLock } from "../exchange/ledger.js";
import { DEFAULT_PRODUCTS, JOB_ID, PRODUCT_ID, QUOTE_CURRENCIES, cancelOrders, findOrder, placeOrder, planOrder, previewOf, readProduct, reconcile, refuse, seen } from "../exchange/orders.js";
import { flags, out } from "./io.js";
import { authorizeOwner } from "./sign.js";

const SOURCE = "Coinbase Advanced Trade";
const RECORD = "this kit's exchange record";
const now = () => new Date().toISOString();

/** An argument with the shape of a credential: refused before anything is read, and never repeated. */
const CREDENTIAL = [/PRIVATE KEY/i, /apiKeys\//i, /organizations\//i, /eyJ[\w-]{8,}\./, /^[A-Za-z0-9+/=_-]{64,}$/];

function refuseCredentials(args) {
  const typed = [...args, ...Object.values(flags).flat()].filter((v) => typeof v === "string");
  const own = [process.env[ENV.name], ...String(process.env[ENV.key] ?? "").split(/\\n|\n/).filter((l) => l.length >= 16 && !l.startsWith("-----"))].filter(Boolean);
  if (typed.some((v) => CREDENTIAL.some((re) => re.test(v)) || own.some((s) => v.includes(s)))) {
    throw new UsageError(`An argument looks like an exchange credential. It is not repeated here and nothing was done. The key is read from the environment only (${ENV.name} and ${ENV.key}, or ${ENV.file}). If this was a real key, the owner should delete it at the exchange.`);
  }
}

const connect = () => exchangeClient(credentials());

function amount(flag, { required = false } = {}) {
  const v = flags[flag];
  if (v === undefined) {
    if (required) throw new UsageError(`--${flag} is needed`);
    return null;
  }
  if (!(dec(v) > 0n)) throw new UsageError(`--${flag} takes a plain number above 0, such as 25 or 0.001`);
  return str(dec(v));
}

/** A limit of the owner's: dollars, `none` (null: no limit), or `kept` when the command names none. */
const limitOf = (flag, kept) => (flags[flag] === undefined ? kept : flags[flag].trim().toLowerCase() === "none" ? null : amount(flag));

/** A read with no key configured: it says so, with null for what it cannot know. */
const unconfigured = (fields) => {
  const note = `No exchange key is configured (${ENV.name} and ${ENV.key}, or ${ENV.file}, set by the owner).`;
  out(note, { configured: false, note, source: SOURCE, ...fields });
};

/** The side is the second word, or --side (how the MCP tool passes it). */
function market(args) {
  const product = String(args[1] ?? "").toUpperCase();
  if (args[2] && flags.side && args[2].toLowerCase() !== flags.side.toLowerCase()) throw new UsageError("The side was given twice and differs.");
  const side = String(args[2] ?? flags.side ?? "").toUpperCase();
  if (!PRODUCT_ID.test(product) || !["BUY", "SELL"].includes(side)) throw new UsageError("usage: sato-agent exchange order|quote <product> <buy|sell>, for example BTC-USD buy");
  return { product, side };
}

function sizes() {
  const [size, quoteSize] = [amount("size"), amount("quote-size")];
  if ((size === null) === (quoteSize === null)) throw new UsageError("Give one of --size (in the coin) or --quote-size (in dollars).");
  return { size, quoteSize };
}

/** The permissions as read just now, and why no order can be placed with them. */
async function permissions(api) {
  try {
    const reading = permissionReading(await api.keyPermissions());
    return { reading, refused: tradeRefusals(reading), read_at: now(), problem: null };
  } catch (err) {
    if (!(err instanceof ExchangeError)) throw err;
    return { reading: null, refused: tradeRefusals(null), read_at: now(), problem: err.message };
  }
}

/** Read again before every order. */
async function mayTrade(api) {
  const { reading, refused } = await permissions(api);
  if (refused.length) refuse(refused[0].rule, refused.map((r) => r.message).join(" "), { observed: refused[0].observed });
  return reading;
}

const limitsLine = (l) => `${l.per_order_usd === null ? "no limit" : `$${l.per_order_usd}`} per order, ${l.per_day_usd === null ? "no limit" : `$${l.per_day_usd}`} per 24 hours, ${l.products.join(", ")}`;

export function orderView(o) {
  return {
    job_id: o.job_id,
    client_order_id: o.client_order_id,
    order_id: o.order_id ?? null,
    product_id: o.terms.product,
    side: o.terms.side,
    time_in_force: o.terms.tif,
    limit_price: o.terms.limit_price,
    size: o.base_size,
    status: o.status === "reserved" ? "unknown" : o.status,
    exchange_status: o.exchange_status ?? null,
    filled_size: o.filled_size ?? null,
    filled_value: o.filled_value ?? null,
    average_filled_price: o.average_filled_price ?? null,
    total_fees: o.total_fees ?? null,
    counted_usd_when_placed: o.counted_usd,
    set_aside_usd: str(reserved(o)),
    reason: o.reason ?? null,
    placed_at: o.created_at,
    updated_at: o.updated_at,
    source: o.order_id ? SOURCE : RECORD,
  };
}
const orderLine = (v) => `${v.job_id}  ${v.side} ${v.size} ${v.product_id} at ${v.limit_price} ${v.time_in_force}  ${v.status}  filled ${v.filled_size ?? "unknown"}${v.reason ? `  (${clean(v.reason, 100)})` : ""}`;

async function status() {
  const L = readExchangeLedger();
  const { active } = settingsFrom(L.rows);
  const named = process.env[ENV.portfolio]?.trim() || null;
  let problem = null;
  let api = null;
  if (configured()) {
    try {
      api = connect();
    } catch (err) {
      if (!(err instanceof PlainError)) throw err;
      problem = err.message;
    }
  }
  const read = api ? await permissions(api) : null;
  const refused = read ? [...read.refused] : [{ rule: "exchange_not_configured", message: problem ?? `No exchange key is configured (${ENV.name} and ${ENV.key}, or ${ENV.file}).` }];
  const other = read?.reading && active ? portfolioRefusal(read.reading.portfolio_uuid, active) : null;
  if (other) refused.push(other);
  if (L.damaged) refused.push({ rule: "exchange_ledger_damaged", message: L.damaged });
  if (!active) refused.push({ rule: "exchange_not_enabled", message: "The owner has not enabled exchange orders (`sato-agent exchange enable`)." });
  const stopped = readStop().stopped;
  if (stopped) refused.push({ rule: "kit_stopped", message: "The kit is stopped: no new order. Cancelling still works." });
  let day = null;
  if (!L.damaged) {
    const use = dayUse(ordersFrom(L.rows));
    const left = active && active.per_day_usd !== null ? dec(active.per_day_usd) - use.total : null; // null: no limit to have left
    day = { filled_usd: str(use.filled), set_aside_usd: str(use.held), used_usd: str(use.total), remaining_usd: left === null ? null : str(left > 0n ? left : 0n), as_of: now(), source: RECORD };
  }
  const obj = {
    exchange: SOURCE,
    configured: Boolean(api),
    credential_problem: problem,
    portfolio_named: named,
    permissions: read?.reading ?? null,
    permissions_read_at: read?.read_at ?? null,
    permissions_problem: read?.problem ?? null,
    trading: refused.length ? "refused" : "ready",
    refused: refused.map(({ rule, message }) => ({ rule, message })),
    limits: active,
    day,
    record_damaged: L.damaged,
  };
  out(
    [
      `Exchange: ${SOURCE}. Orders: ${obj.trading}.`,
      ...obj.refused.map((r) => `  ${r.rule}: ${r.message}`),
      read?.reading && `Key, as the exchange says it (${read.read_at}): view ${read.reading.can_view}, trade ${read.reading.can_trade}, move funds ${read.reading.can_transfer}, portfolio ${read.reading.portfolio_uuid}`,
      active && `Limits: ${limitsLine(active)}`,
      day && `Last 24 hours (${RECORD}): $${day.filled_usd} filled, $${day.set_aside_usd} set aside for open orders. Not part of onchain spending.`,
    ].filter(Boolean).join("\n"),
    obj,
  );
}

async function balances() {
  if (!configured()) return unconfigured({ balances: null });
  const { rows, complete } = await connect().accounts();
  const read_at = now();
  const value = (v) => (typeof v?.value === "string" && dec(v.value) !== null ? v.value : null);
  const list = rows.map((a) => ({ currency: clean(a?.currency, 12), available: value(a?.available_balance), hold: value(a?.hold) })).filter((b) => b.available !== "0" || b.hold !== "0");
  out(
    [`${SOURCE}, read ${read_at}${complete ? "" : " (not the whole list)"}:`, ...list.map((b) => `  ${b.currency}  ${b.available ?? "unknown"}${b.hold && dec(b.hold) ? `  (${b.hold} on hold)` : ""}`), !list.length && "  no balance"].filter(Boolean).join("\n"),
    { source: SOURCE, read_at, complete, balances: list },
  );
}

async function products() {
  if (!configured()) return unconfigured({ products: null });
  const doc = await connect().products();
  if (!Array.isArray(doc.products)) throw new PlainError("The exchange's product list could not be read.");
  const read_at = now();
  const { active } = settingsFrom(readExchangeLedger().rows);
  const allowed = active?.products ?? null;
  const num = (v) => (dec(v) === null ? null : v);
  const list = doc.products
    .filter((p) => p?.product_type === "SPOT" && QUOTE_CURRENCIES.includes(p.quote_currency_id) && PRODUCT_ID.test(p.product_id) && (!flags.allowed || allowed?.includes(p.product_id)))
    .map((p) => ({ product_id: p.product_id, price: num(p.price), base_increment: num(p.base_increment), base_min_size: num(p.base_min_size), quote_min_size: num(p.quote_min_size), price_increment: num(p.price_increment), takes_orders: !(p.is_disabled || p.trading_disabled || p.view_only || p.cancel_only || p.auction_mode), allowed: Boolean(allowed?.includes(p.product_id)) }));
  out([`${SOURCE} spot markets in ${QUOTE_CURRENCIES.join("/")}, read ${read_at}${flags.allowed ? ", the ones your limits list" : ""}:`, ...list.map((p) => `  ${p.product_id}  ${p.price ?? "price unknown"}${p.allowed ? "  allowed" : ""}${p.takes_orders ? "" : "  closed"}`), !list.length && "  none"].filter(Boolean).join("\n"), { source: SOURCE, read_at, allowed, products: list });
}

/** The exchange's preview. With --limit, of that limit order; without, of a market order, which this kit only ever previews. */
async function quote(args) {
  const { product, side } = market(args);
  const { size, quoteSize } = sizes();
  const limit = amount("limit");
  if (!configured()) return unconfigured({ product_id: product, side, preview: null, placed: false });
  const api = connect();
  let p;
  let configuration;
  let counted = null;
  if (limit === null) {
    await readProduct(api, product);
    configuration = { market_market_ioc: size === null ? { quote_size: quoteSize } : { base_size: size } };
    p = await previewOf(api, product, side, configuration);
  } else {
    const plan = await planOrder(api, { product, side, limit, size, quoteSize, ioc: Boolean(flags.ioc) });
    [p, configuration, counted] = [plan.preview, plan.order_configuration, plan.counted_usd];
  }
  const read_at = now();
  const num = (v) => (dec(v === undefined || v === null ? "" : String(v)) === null ? null : String(v));
  const preview = Object.fromEntries(["order_total", "commission_total", "base_size", "quote_size", "best_bid", "best_ask", "est_average_filled_price", "slippage"].map((k) => [k, num(p[k])]));
  out(
    `${SOURCE} preview, ${read_at}: ${side} ${product}. Total ${preview.order_total ?? "unknown"}, exchange fee ${preview.commission_total ?? "unknown"} (the kit adds none). Best bid ${preview.best_bid ?? "unknown"}, best ask ${preview.best_ask ?? "unknown"}.${p.errs.length ? ` The exchange would refuse it: ${p.errs.join(", ")}.` : ""} Nothing was placed.`,
    { source: SOURCE, read_at, product_id: product, side, order_configuration: configuration, preview, errors: p.errs, sato_fee_usd: "0", counted_against_limits_usd: counted, placed: false },
  );
}

async function order(args, dryRun) {
  const { product, side } = market(args);
  const limit = amount("limit", { required: true });
  const input = { product, side, limit, ...sizes(), ioc: Boolean(flags.ioc) };
  const jobId = flags["job-id"] ?? `ex-${randomUUID()}`;
  if (!JOB_ID.test(jobId)) throw new UsageError("--job-id takes up to 80 letters, digits and . _ : -");
  const api = connect();
  const { portfolio_uuid: portfolio } = await mayTrade(api);
  const r = await placeOrder(api, { jobId, input, portfolio, dryRun });
  if (r.dryRun) {
    const request = { method: "POST", url: "https://api.coinbase.com/api/v3/brokerage/orders", body: r.request };
    return out(
      `Dry run: nothing was sent to place an order and nothing was written. Would send:\n${JSON.stringify(request, null, 2)}\nCounted against the limits: $${r.plan.counted_usd} (fee in the preview: $${r.plan.fee_usd}, from ${SOURCE}).`,
      { result: "dry_run", job_id: jobId, request, fee_usd_preview: r.plan.fee_usd, sato_fee_usd: "0", counted_usd: r.plan.counted_usd, day: r.day, source: SOURCE, read_at: now() },
    );
  }
  const view = orderView(r.order);
  out(
    `${r.replay ? "This job id already has its order. Nothing new was sent" : "Order placed"}: ${orderLine(view)}\nJob id: ${jobId}${r.plan ? `\nFee in the exchange's preview: $${r.plan.fee_usd}. The kit adds no fee.` : ""}`,
    { result: r.replay ? "replayed" : "placed", ...(r.replay ? { existing: true } : {}), job_id: jobId, order: view, fee_usd_preview: r.order.fee_usd, sato_fee_usd: "0", day: r.day ?? null, read_at: now() },
  );
}

/** The record's orders with what the exchange says now laid over them. It writes nothing. */
async function looked(list) {
  const api = list.some((o) => !CLOSED.includes(o.status)) ? connect() : null;
  const unread = [];
  const views = [];
  for (const o of list) {
    let shown = o;
    if (api && !CLOSED.includes(o.status)) {
      try {
        shown = await seen(api, o);
      } catch (err) {
        if (!(err instanceof ExchangeError)) throw err;
        unread.push({ job_id: o.job_id, reason: err.message });
      }
    }
    views.push(orderView(shown));
  }
  return { views, unread };
}

function record() {
  const L = readExchangeLedger();
  if (L.damaged) throw new PlainError(`The exchange record is damaged (${L.damaged}). The exchange's own site shows the orders.`);
  return [...ordersFrom(L.rows).values()];
}

async function orders() {
  const all = record();
  const { views, unread } = await looked(flags.open ? all.filter((o) => !CLOSED.includes(o.status)) : all.slice(-50));
  const list = flags.open ? views.filter((v) => !CLOSED.includes(v.status)) : views;
  out([`Exchange orders this kit placed${flags.open ? " that are not over" : ""} (read ${now()}):`, ...list.map((v) => `  ${orderLine(v)}`), !list.length && "  none", unread.length && `  ${unread.length} could not be read at the exchange; shown as last recorded.`].filter(Boolean).join("\n"), { orders: list, unread, read_at: now() });
}

async function orderStatus(args) {
  if (!args[1]) throw new UsageError("usage: sato-agent exchange order-status <order id|job id>");
  record();
  const o = findOrder(args[1]);
  if (!o) return out("This kit's exchange record has no order with that id. It lists only orders the kit placed.", { found: false, order: null, source: RECORD, read_at: now() });
  const { views, unread } = await looked([o]);
  out(orderLine(views[0]), { found: true, order: views[0], unread, read_at: now() });
}

async function cancel(args) {
  const id = args[1] ?? null;
  if (Boolean(id) === Boolean(flags.all)) throw new UsageError("usage: sato-agent exchange cancel <order id|job id>, or --all for every open order this kit placed");
  let r;
  try {
    r = await cancelOrders(connect(), id);
  } catch (err) {
    if (err instanceof ExchangeError && !err.definite) throw unknownOutcome(new PlainError(`Whether the cancel was carried out is not known (${err.message}). Look with \`sato-agent exchange orders\`; cancelling again is fine.`));
    throw err;
  }
  const list = r.orders.map(orderView);
  const failed = r.results.filter((x) => !x.accepted);
  if (failed.length || r.unplaced.length) process.exitCode = 1;
  out(
    [
      r.results.length ? `The exchange accepted ${r.results.length - failed.length} of ${r.results.length} cancels.` : "No open order to cancel.",
      ...failed.map((x) => `  not cancelled: ${x.order_id} (${x.reason ?? "no reason given"})`),
      ...list.map((v) => `  ${orderLine(v)}`),
      r.unplaced.length && `  Not yet shown by the exchange, so there is nothing to cancel by: ${r.unplaced.join(", ")}. Run \`sato-agent exchange reconcile\`.`,
      r.record_damaged && "  The exchange record is damaged, so the result was not written to it.",
    ].filter(Boolean).join("\n"),
    { results: r.results, orders: list, unplaced_job_ids: r.unplaced, record_damaged: r.record_damaged, read_at: now() },
    failed.length || r.unplaced.length ? { code: "not_all_cancelled", message: "Not every order was cancelled." } : undefined,
  );
}

async function reconcileCommand() {
  const r = await reconcile(connect());
  const list = r.orders.slice(-50).map(orderView);
  out([`Looked up ${r.orders.length} recorded order(s). Nothing was placed or cancelled.`, ...list.filter((v) => !CLOSED.includes(v.status)).map((v) => `  ${orderLine(v)}`), r.unread.length && `  ${r.unread.length} could not be read at the exchange.`].filter(Boolean).join("\n"), { orders: list, unread: r.unread, read_at: now() });
}

function productList(fallback) {
  if (flags.products === undefined) return fallback;
  const list = [...new Set(flags.products.split(",").map((p) => p.trim().toUpperCase()).filter(Boolean))];
  if (!list.length || list.length > 20 || !list.every((p) => PRODUCT_ID.test(p))) throw new UsageError("--products takes up to 20 market ids, such as BTC-USD,ETH-USD");
  return list;
}

/** Whether limit `a` lets through no more than limit `b`. null is no limit. */
const atMost = (a, b) => b === null || (a !== null && dec(a) <= dec(b));

function checked(limits) {
  if (limits.per_order_usd !== null && !atMost(limits.per_order_usd, limits.per_day_usd)) throw new UsageError("--per-order cannot be more than --per-day");
  return limits;
}

/** Limits that let the kit do more: they start with the owner's approval code. */
async function raise(command, limits, api) {
  await mayTrade(api);
  for (const p of limits.products) await readProduct(api, p);
  const portfolio = process.env[ENV.portfolio].trim().toLowerCase();
  const L = readExchangeLedger();
  await authorizeOwner({ cmd: command, ...limits, portfolio }, [
    `Let this agent place spot limit orders on your ${SOURCE} portfolio ${portfolio}, without asking each time:`,
    `  ${limits.per_order_usd === null ? "no limit" : `at most $${limits.per_order_usd}`} per order and ${limits.per_day_usd === null ? "no limit" : `${limits.per_order_usd === null ? "at most " : ""}$${limits.per_day_usd}`} per 24 hours (buys and sells, fees included)`,
    `  markets: ${limits.products.join(", ")}`,
    "It starts when you approve. No market orders, transfers or withdrawals. USDC counts as a dollar.",
    ...(L.damaged ? ["The exchange record is damaged. It is set aside, and what was filled before is no longer counted."] : []),
  ]);
  await withExchangeLock(async () => {
    if (readExchangeLedger().damaged) setAsideDamaged();
    // With the portfolio the card named: the gate holds every order to it.
    // `effective_at` is what an older kit reading this record goes by.
    appendExchange({ kind: "raise", limits: { ...limits, portfolio }, effective_at: new Date().toISOString() });
  });
  const open = limits.per_order_usd === null || limits.per_day_usd === null;
  out(`Approved. Exchange orders are on now: ${limitsLine(limits)}.${open ? " To add a limit: `sato-agent exchange limits --per-order <usd> --per-day <usd>`, in force at once." : ""} \`sato-agent exchange disable\` ends new orders at once.`, { approved: true, limits: settingsFrom(readExchangeLedger().rows).active });
}

async function enable() {
  const limits = checked({ per_order_usd: limitOf("per-order", null), per_day_usd: limitOf("per-day", null), products: productList([...DEFAULT_PRODUCTS]) });
  await raise("exchange enable", limits, connect());
}

async function limitsCommand() {
  const { active } = settingsFrom(readExchangeLedger().rows);
  const asked = ["per-order", "per-day", "products"].some((f) => flags[f] !== undefined);
  if (!asked) {
    return out(
      active ? `Exchange limits: ${limitsLine(active)}` : "Exchange orders are not enabled.",
      { limits: active, source: RECORD, read_at: now() },
    );
  }
  // Read and written under one lock: a "lower" made from limits read earlier could undo a disable or another lower in between.
  const [limits, lowered] = await withExchangeLock(async () => {
    const now = settingsFrom(readExchangeLedger().rows);
    const base = now.active;
    if (!base) throw new PlainError("Exchange orders are not enabled: use `sato-agent exchange enable`.");
    const next = checked({ per_order_usd: limitOf("per-order", base.per_order_usd), per_day_usd: limitOf("per-day", base.per_day_usd), products: productList(base.products), portfolio: base.portfolio });
    const lower = atMost(next.per_order_usd, base.per_order_usd) && atMost(next.per_day_usd, base.per_day_usd) && next.products.every((p) => now.active.products.includes(p));
    if (lower) appendExchange({ kind: "lower", limits: next });
    return [next, lower];
  });
  if (!lowered) return raise("exchange limits", limits, connect());
  out(`Exchange limits are now ${limitsLine(limits)}.`, { limits });
}

async function disable() {
  if (readExchangeLedger().damaged) return out("The exchange record is damaged, so no order can be placed already.", { limits: null });
  await withExchangeLock(async () => appendExchange({ kind: "disable" }));
  out("Exchange orders are disabled. Open orders stay open: `sato-agent exchange cancel --all` cancels them.", { limits: null });
}

export async function main(command, args) {
  switch (command) {
    case "exchange": {
      refuseCredentials(args);
      const sub = args[0];
      try {
        if (sub === "status") return await status();
        if (sub === "balances") return await balances();
        if (sub === "products") return await products();
        if (sub === "quote") return await quote(args);
        if (sub === "order") return await order(args, Boolean(flags["dry-run"]));
        if (sub === "orders") return await orders();
        if (sub === "order-status") return await orderStatus(args);
        if (sub === "cancel") return await cancel(args);
        if (sub === "reconcile") return await reconcileCommand();
        if (sub === "enable") return await enable();
        if (sub === "limits") return await limitsCommand();
        if (sub === "disable") return await disable();
      } catch (err) {
        if (err instanceof ExchangeError) throw new PlainError(`${SOURCE}: ${err.message}.`);
        throw err;
      }
      throw new UsageError("usage: sato-agent exchange status|balances|products|quote|order|orders|order-status|cancel|reconcile|enable|limits|disable", "unknown_command");
    }
  }
}
