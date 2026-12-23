# The kit as an MCP server

`sato-agent mcp` gives an AI host (an MCP client) tools for this agent's folder. When the host closes the server's input, requests it
had already sent are still answered, for up to 10 seconds, and then the server ends. A stop signal ends it at once.

## Reading is always on

The host can always look things up: the account and what is left of the limits (`overview`, `mcp_status`), what works on each chain (`chains`), jobs and their outcomes (`jobs`, `job`), prices, tokens and Sato Hub's listings. These tools sign nothing, spend nothing and change nothing. With `sato-agent mcp --read-only` they are the only tools.

## Actions are off until the owner turns them on, once

The owner runs this in a terminal, not through the host:

```
sato-agent mcp actions on
```

It prints a code, and the same command with `--approve <code>` confirms. It takes effect 24 hours later. `sato-agent mcp actions off` stops it at once.

While actions are on the server also lists:

| Tool | What it does |
|---|---|
| `send`, `swap`, `bridge`, `pay`, `checkout`, `giftcard_buy` | spend from the wallet |
| `perps_open`, `perps_close` | open or close a perpetual position on Hyperliquid |
| `exchange_order`, `exchange_cancel` | place or cancel a spot order on the owner's exchange account |
| `auto_pause` | pause one automation rule |

A tool that spends is listed only when the owner chose its module (`sato-agent policy set --modules ...`). `perps_close`, `exchange_cancel` and `auto_pause` only lower what is at risk, so they are listed whenever actions are on.

Inside the owner's limits a tool acts without asking again. Outside them it is refused, and the answer names the rule. Where the owner set approval to ask, the answer says the owner is needed; it carries no code.

## Preview, then execute

1. Call the tool with its arguments. `dry_run` is true unless you say otherwise: nothing is signed or sent, and the answer has a `job_id`.
2. Call it again with the same arguments, `dry_run: false` and that `job_id`.

The same `job_id` never acts twice. A repeat returns the stored outcome with `existing: true`. If the host stops the server or a call times out, ask `job` with the `job_id` before doing anything else.

What a preview does outside this computer:

- `send`, `checkout`: reads the chain.
- `swap`, `bridge`: reads the chain and asks Sato Hub for a quote. **A quote request is made, and it carries the wallet address** (for a bridge, the addresses on both chains). In practice mode no quote request leaves and no address is sent.
- `pay` with `GET` (the default): sends the request once, unpaid, to read the price the seller asks. That is how an x402 price is learned. A server that asks for no payment answers it and may act on it.
- `pay` with `method: "POST"`: sends nothing, because even an empty POST is a request the server may act on. The answer says `request_made: false` and `price_usd: null` (unknown, not zero). Executing it needs `max_price`.
- `giftcard_buy`: a product and a face value are enough. It does not sign in and makes no invoice. It reads the product only when a saved Bitrefill session allows it. The store's invoice sets the USDC price when you execute.
- `perps_open`, `perps_close`: reads Hyperliquid and shows the order. It does not ask Sato Hub for the plan.

## `max_price`

`pay` and `giftcard_buy` take `max_price`, in dollars: the most this one call may pay. A higher price is refused with the rule `price_over_max` and nothing is signed. It can only narrow what the owner allowed; the owner's limits are checked as well. It is required to execute a `POST` (`max_price_required`), since no preview showed its price. It is not part of the job: you may add or lower it between the preview and the execution. For a gift card the price is checked after the store has made its invoice and before anything is paid; an invoice that is not paid expires.

`exchange_cancel` and `auto_pause` have no preview: they act at once and take no `job_id`.

## Practice mode

`sato-agent mcp --practice` serves the practice folder: a simulated network and play money. The owner turns actions on there as a separate step (`sato-agent mcp actions on --practice`). Every result carries `practice: true`, and the practice banner goes to standard error, never into the protocol.

Reads work, and `send`, swaps on EVM chains and `pay` to a server on this computer act on the simulation. `bridge`, `checkout`, `giftcard_buy`, the perps tools and the exchange tools answer `practice_not_available`. No transaction or order is sent to a real network.

## What is never offered

No tool approves anything, takes an approval code, raises a limit, changes a setting, a module or the wallet, shows, backs up or restores a key, or turns actions on. Wallet addresses are shown. Private keys, recovery phrases and API secrets are not part of any tool's answer.
