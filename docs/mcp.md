# The kit as an MCP server

`sato-agent mcp` gives an AI host (an MCP client) tools for this agent's folder.

## Reading is always on

The host can always look things up: the account and what is left of the limits (`overview`, `mcp_status`), jobs and their outcomes (`jobs`, `job`), prices, tokens and Sato Hub's listings. These tools sign nothing, spend nothing and change nothing. With `sato-agent mcp --read-only` they are the only tools.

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

- `send`, `swap`, `checkout`, `bridge`: reads the chain and asks for quotes.
- `pay`: sends the request once, unpaid, to read the price. A server that asks for no payment answers it and may act on it.
- `giftcard_buy`: does not sign in and makes no invoice. It reads the product only when a saved Bitrefill session allows it. The USDC price is unknown until the purchase.
- `perps_open`, `perps_close`: reads Hyperliquid and shows the order. It does not ask Sato Hub for the plan.

`exchange_cancel` and `auto_pause` have no preview: they act at once and take no `job_id`.

## What is never offered

No tool approves anything, takes an approval code, raises a limit, changes a setting, a module or the wallet, shows, backs up or restores a key, or turns actions on. Wallet addresses are shown. Private keys, recovery phrases and API secrets are not part of any tool's answer.
