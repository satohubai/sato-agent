# Exchange orders (Coinbase Advanced Trade)

**Preview: tested only against a stand-in for the exchange.** No request has been sent to Coinbase from this code, and no real API
key has been used with it. The stand-in is built from the documented shapes listed below.

## What it is

`sato-agent exchange ...` places spot limit orders on your own Coinbase account. The exchange account takes orders; it is not a
wallet that signs transactions. No Sato fee is added. The exchange's fee is the one its preview states.

The kit has no code for market orders (it only previews them), margin, futures, conversions, transfers or withdrawals.

## Setting it up (the owner)

1. Put the money the agent may trade in its own portfolio at Coinbase.
2. Create a CDP API key for that portfolio with **view** and **trade**, without **transfer**, using the **ECDSA (ES256)** signature
   algorithm. Ed25519 keys are not supported by this connector.
3. Set, in the environment the kit runs in (never on a command line):

| Variable | What |
| --- | --- |
| `SATO_AGENT_CB_KEY_NAME` and `SATO_AGENT_CB_PRIVATE_KEY` | the key name (`organizations/.../apiKeys/...`) and its PEM private key (literal `\n` is accepted) |
| or `SATO_AGENT_CB_KEY_FILE` | the path of the JSON file Coinbase offers (`name`, `privateKey`) |
| `SATO_AGENT_CB_PORTFOLIO` | the portfolio id the key must belong to |

4. `sato-agent exchange status` shows what the key may do and the portfolio it belongs to.
5. `sato-agent exchange enable [--per-order <usd|none>] [--per-day <usd|none>] [--products BTC-USD,ETH-USD,SOL-USD]`. Exchange orders
   use their own limits, and both are optional: leave one out, or give `none`, for no limit. You get an approval code, and trading is
   on as soon as you approve. After that, orders inside your limits need no prompt.

The key is read from the environment or the file each run. The kit does not store it, print it or put it in JSON or in its record.
The kit cannot keep a program on your computer that can read your environment from reading it.

## Before every order

The connector reads the key's permissions and refuses unless the key can view and trade, **cannot** transfer, belongs to the
portfolio you named, and that portfolio is not a derivatives (INTX) one. If the answer does not say "cannot transfer", it refuses;
balances, markets and previews still work. The limits are stored with the portfolio you approved them for: after a change of
key and portfolio id, orders are refused until you run `exchange enable` again.

## Limits

- Only the listed markets (spot, priced in USD or USDC). USDC is counted as one dollar.
- `--per-order`: the order's value at its limit price (for a sell, the higher of the limit and the market) plus the previewed fee.
- `--per-day`: the last 24 hours. Fills count from when the kit first saw them. The unfilled part of an open order stays set aside
  however old it is. An order whose outcome is unknown counts in full.
- Exchange spending has its own record, `exchange-ledger.jsonl` in the kit folder. It is never added to onchain spending.
- A lower limit applies at once. A higher limit or a new market needs a new approval, and applies as soon as you give it.
- `exchange disable` ends new orders at once. Open orders stay until cancelled.

There is no check of the limit price against the market: a limit far from the market can fill at the market's price (a buy above
it fills at or below your limit; a sell below it fills at or above it).

## Orders

```
sato-agent exchange quote BTC-USD buy --quote-size 20
sato-agent exchange order BTC-USD buy --limit 90000 --quote-size 20 [--ioc] [--job-id rebalance-1] [--dry-run]
sato-agent exchange orders [--open]
sato-agent exchange order-status <order id|job id>
sato-agent exchange cancel <order id|job id> | --all
sato-agent exchange reconcile
```

- Without `--ioc` the order rests until filled or cancelled (`limit_limit_gtc`). With it, what can fill at once fills and the rest
  is cancelled (`sor_limit_ioc`).
- A dollar size (`--quote-size`) is turned into a coin size at the limit price, rounded down.
- `--job-id` names the job. The same job id with the same terms returns the existing order; with other terms it is refused. Without
  one, a new id is made and printed: give your own if you may need to repeat the command.
- If the answer to an order is lost, its state is `unknown`. It is not sent again. `exchange reconcile` looks it up by the client
  order id. One the exchange does not show is marked `not_found` only after 24 hours, and only when its list was read whole.
- While the kit is stopped, new orders are refused. Cancelling works, also when the key or the limits would refuse an order.
- `cancel --all` cancels the open orders **this kit placed**, not others on the account. An accepted cancel can still lose the race
  to a fill; the output shows what the exchange says afterwards.
- If the record is damaged, orders are refused. `cancel <order id>` still works. Enabling again sets the damaged file aside.

`orders`, `order-status` and the MCP tools write nothing; `reconcile` and `order` update the record. The MCP server offers
`exchange_status`, `exchange_balances`, `exchange_products`, `exchange_quote`, `exchange_orders` and `exchange_order_status`.
None of them places or cancels an order.

## The exchange's API, as read on 2026-12-22

Base address `https://api.coinbase.com/api/v3/brokerage`.

**Authentication.** `Authorization: Bearer <JWT>`, one token per request, expiring after 2 minutes. Header `alg: ES256`, `typ: JWT`,
`kid` (key name), `nonce`. Claims `iss: "cdp"`, `sub` (key name), `nbf`, `exp`, `uri` (`"GET api.coinbase.com/api/v3/brokerage/..."`,
without the query). Node's `crypto` signs it (`sha256`, `dsaEncoding: "ieee-p1363"`); no dependency.
<https://docs.cdp.coinbase.com/coinbase-app/authentication-authorization/api-key-authentication> says Ed25519 keys are not
supported there. <https://docs.cdp.coinbase.com/get-started/authentication/overview> says both kinds work. This connector takes
ECDSA only. The key file's field names are from <https://github.com/coinbase/coinbase-advanced-py>.

| Call | Fields used |
| --- | --- |
| `GET /key_permissions` | `can_view`, `can_trade`, `can_transfer`, `portfolio_uuid`, `portfolio_type` (`UNDEFINED`, `DEFAULT`, `CONSUMER`, `INTX`) |
| `GET /accounts` | `accounts[].currency`, `available_balance.value`, `hold.value`; `has_next`, `cursor` |
| `GET /products`, `GET /products/{id}` | `product_id`, `product_type`, `price`, `base_increment`, `quote_increment`, `price_increment`, `base_min_size`, `base_max_size`, `quote_min_size`, `quote_max_size`, `quote_currency_id`, `is_disabled`, `trading_disabled`, `view_only`, `cancel_only`, `auction_mode` |
| `POST /orders/preview` | send `product_id`, `side`, `order_configuration`; read `errs`, `commission_total`, `order_total`, `base_size`, `quote_size`, `best_bid`, `best_ask`, `est_average_filled_price`, `slippage` |
| `POST /orders` | send `client_order_id`, `product_id`, `side`, `order_configuration` (`limit_limit_gtc` with `base_size`, `limit_price`, `post_only`, or `sor_limit_ioc` with `base_size`, `limit_price`); read `success`, `success_response.order_id`, `error_response.error`, `.message`. A `client_order_id` already used returns the existing order |
| `GET /orders/historical/{order_id}` | `order.status` (`PENDING`, `OPEN`, `FILLED`, `CANCELLED`, `EXPIRED`, `FAILED`, `UNKNOWN_ORDER_STATUS`, `QUEUED`, `CANCEL_QUEUED`, `EDIT_QUEUED`), `order_id`, `client_order_id`, `filled_size`, `filled_value`, `average_filled_price`, `total_fees` |
| `GET /orders/historical/batch` | query `product_ids`, `start_date`, `limit`, `cursor` (there is no filter by client order id); read `orders`, `has_next`, `cursor` |
| `GET /orders/historical/fills` | documented (`fills[].trade_id`, `order_id`, `price`, `size`, `commission`, `trade_time`); not used, the order's totals are |
| `POST /orders/batch_cancel` | send `order_ids`; read `results[].success`, `failure_reason`, `order_id` |

Sources: <https://docs.cdp.coinbase.com/api-reference/advanced-trade-api/rest-api/advanced-trade-spec.yaml>,
<https://docs.cdp.coinbase.com/api-reference/advanced-trade-api/rest-api/data-api/get-api-key-permissions>,
<https://docs.cdp.coinbase.com/api-reference/advanced-trade-api/rest-api/orders/create-order>. `GET /portfolios` exists
(`name`, `uuid`, `type`, `deleted`) and is not used.

**Sandbox** (<https://docs.cdp.coinbase.com/coinbase-business/advanced-trade-apis/sandbox>):
`https://api-sandbox.coinbase.com/api/v3/brokerage/...` returns fixed mocked responses without authentication, for accounts,
orders and portfolios. It lists no key-permissions or products call, so the kit does not use it.

## Not proven

- That Coinbase accepts these requests and tokens, and answers in these shapes.
- That `can_transfer` is `false` for a key created without transfer permission.
- How long an order takes to appear in the order list after a lost answer.
