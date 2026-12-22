// The only calls this kit makes to the exchange. There is no transfer, withdrawal, conversion, portfolio move, margin or futures
// call here, and none may be added: the kit places and cancels spot limit orders, and reads.

import { clean } from "../text.js";
import { assertNotStopped } from "../stop.js";
import { userAgent } from "../version.js";
import { API_HOST, requestToken } from "./jwt.js";

const ROOT = "/api/v3/brokerage";
const TIMEOUT_MS = 20_000;
const MAX_PAGES = 20;
/** The only order shapes a new order may have: a resting limit, or an immediate-or-cancel limit. */
export const ORDER_SHAPES = Object.freeze(["limit_limit_gtc", "sor_limit_ioc"]);
const ID = /^[A-Za-z0-9-]{1,80}$/;

/**
 * A request that did not answer as asked. `definite`: the exchange answered and said no, so nothing was done. Otherwise what
 * happened is not known (no answer, a server error, an answer that cannot be read).
 */
export class ExchangeError extends Error {
  constructor(message, { definite, status = null }) {
    super(message);
    this.definite = definite;
    this.status = status;
  }
}

/** Server text, on one line, without anything shaped like a login token or the key's name. */
function quoted(text, keyName) {
  return clean(String(text ?? "").replaceAll(keyName, "[key name]").replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[token]"), 200);
}

export function exchangeClient(creds, { fetchImpl = globalThis.fetch } = {}) {
  async function call(method, path, { query, body } = {}) {
    const url = new URL(`https://${API_HOST}${path}`);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null) for (const one of [v].flat()) url.searchParams.append(k, String(one));
    const headers = { authorization: `Bearer ${requestToken(creds, method, path)}`, "user-agent": userAgent(), accept: "application/json" };
    if (body) headers["content-type"] = "application/json";
    let res;
    let text;
    try {
      res = await fetchImpl(url.href, { method, headers, body: body && JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "error" });
      text = await res.text();
    } catch (err) {
      throw new ExchangeError(`no answer from the exchange (${err?.name === "TimeoutError" ? "timed out" : "the connection failed"})`, { definite: false });
    }
    let doc = null;
    try {
      doc = JSON.parse(text);
    } catch {
      /* handled below */
    }
    if (!res.ok) {
      // 408, 429 and every 5xx leave it open whether the request was carried out.
      const definite = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
      const said = quoted(doc?.message ?? doc?.error ?? "", creds.keyName);
      throw new ExchangeError(`the exchange answered HTTP ${res.status}${said ? `: ${said}` : ""}`, { definite, status: res.status });
    }
    if (!doc || typeof doc !== "object") throw new ExchangeError("the exchange's answer could not be read", { definite: false, status: res.status });
    return doc;
  }

  /** Every page of a list. `complete` is false when the pages did not end. */
  async function pages(path, field, query) {
    const rows = [];
    let cursor;
    for (let i = 0; i < MAX_PAGES; i++) {
      const doc = await call("GET", path, { query: { ...query, cursor } });
      if (!Array.isArray(doc[field])) throw new ExchangeError("the exchange's answer could not be read", { definite: false });
      rows.push(...doc[field]);
      cursor = doc.cursor || undefined;
      if (doc.has_next === false || !cursor) return { rows, complete: !doc.has_next };
    }
    return { rows, complete: false };
  }

  const safeId = (id) => {
    if (typeof id !== "string" || !ID.test(id)) throw new ExchangeError("that is not an order id of the exchange", { definite: true });
    return id;
  };

  return {
    keyPermissions: () => call("GET", `${ROOT}/key_permissions`),
    accounts: () => pages(`${ROOT}/accounts`, "accounts", { limit: 250 }),
    products: () => call("GET", `${ROOT}/products`, { query: { product_type: "SPOT" } }),
    product: (id) => call("GET", `${ROOT}/products/${encodeURIComponent(id)}`),
    /** Prices an order. It places nothing. */
    preview: (body) => call("POST", `${ROOT}/orders/preview`, { body }),
    /** The one call that places an order. Refused while the kit is stopped. */
    async createOrder(order) {
      const shapes = Object.keys(order.order_configuration ?? {});
      if (shapes.length !== 1 || !ORDER_SHAPES.includes(shapes[0])) throw new ExchangeError("only limit orders are placed by this kit", { definite: true });
      const body = { client_order_id: order.client_order_id, product_id: order.product_id, side: order.side, order_configuration: order.order_configuration };
      assertNotStopped();
      return call("POST", `${ROOT}/orders`, { body });
    },
    getOrder: async (id) => (await call("GET", `${ROOT}/orders/historical/${safeId(id)}`)).order ?? null,
    listOrders: (query) => pages(`${ROOT}/orders/historical/batch`, "orders", query),
    /** Cancelling only takes an order away, so it is not held back by the stop. */
    cancel: (ids) => call("POST", `${ROOT}/orders/batch_cancel`, { body: { order_ids: ids.map(safeId) } }),
  };
}
