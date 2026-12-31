# The kit as an MCP server

`sato-agent mcp` gives an AI host (an MCP client) tools for this agent's folder. When the host closes the server's input, requests it
had already sent are still answered, for up to 10 seconds, and then the server ends. A stop signal ends it at once.

## Quickstart

Start read-only. The host can look things up, and no tool that spends is served. You need Node 20.18 or newer and no setup:

```
npx -y sato-agent@0.8.1 mcp --read-only
```

A host runs that command itself, so put it in the host's configuration. `mcp` is required, and each word is its own entry in
`args`. Pick your host:

Claude Desktop (`claude_desktop_config.json`, opened from Settings > Developer > Edit Config; quit and reopen the app after
saving) and Cursor (`~/.cursor/mcp.json`, or `.cursor/mcp.json` in a project):

```json
{
  "mcpServers": {
    "sato-agent": { "command": "npx", "args": ["-y", "sato-agent@0.8.1", "mcp", "--read-only"] }
  }
}
```

Claude Code:

```
claude mcp add --transport stdio sato-agent -- npx -y sato-agent@0.8.1 mcp --read-only
```

VS Code with GitHub Copilot (`.mcp.json` at the workspace root, or `~/.copilot/mcp-config.json`):

```json
{
  "mcpServers": {
    "sato-agent": { "type": "stdio", "command": "npx", "args": ["-y", "sato-agent@0.8.1", "mcp", "--read-only"], "tools": ["*"] }
  }
}
```

An older `.vscode/mcp.json` uses the key `servers` in place of `mcpServers`, with the same `command` and `args`.

Codex:

```
codex mcp add sato-agent -- npx -y sato-agent@0.8.1 mcp --read-only
```

or in `~/.codex/config.toml`:

```toml
[mcp_servers.sato-agent]
command = "npx"
args = ["-y", "sato-agent@0.8.1", "mcp", "--read-only"]
```

OpenClaw:

```
openclaw mcp set sato-agent '{"command":"npx","args":["-y","sato-agent@0.8.1","mcp","--read-only"]}'
```

Hermes (`~/.hermes/config.yaml`):

```yaml
mcp_servers:
  sato-agent:
    command: "npx"
    args: ["-y", "sato-agent@0.8.1", "mcp", "--read-only"]
```

Any other host that starts a stdio server takes the same command and `args`. These entries follow each host's own
documentation. The kit's server has been run with the client of the official MCP SDK. The read-only entry
for 0.8.0 was also run from an empty config on 2026-12-30: Claude Code 2.1.347 and Codex CLI 0.179.0 connect and list 41 tools,
`chains` among them, and in Claude Code the same entry without `mcp` shows as failed. The kit has not been run inside the other
hosts here.

### Let it act

1. Give the agent its own wallet, once, in a terminal: `npx -y sato-agent@0.8.1 init`.
2. Take `"--read-only"` out of the entry and restart the host.

The action tools are on from the start, and an action asks for the owner's approval until the owner automates it (below). Limits
are optional: `npx -y sato-agent@0.8.1 policy set` adds any of them (see the README). The server and the terminal commands use
`~/.sato-agent`, unless `SATO_AGENT_HOME` names another folder: then give the same one to both (in most configs,
`"env": { "SATO_AGENT_HOME": "/that/folder" }`). With the kit installed, the command can be the full path of `sato-agent`
in place of `npx`, with `"args": ["mcp"]`.

### It prints help and closes

If the host's log shows the list of commands and then the server disconnects, the entry starts `sato-agent` without `mcp`. Add it:
`"args": ["-y", "sato-agent@0.8.1", "mcp"]`, not `["-y", "sato-agent@0.8.1"]`. If the log says `unknown command "mcp --read-only"`,
two words were written as one: each goes in its own entry. If the host cannot find `npx`, give its full path (`command -v npx`
prints it).

If the log shows `npm error enoent` with a path under `_npx`, the first download was cut off: delete that one folder under
`_npx` and start the server again.

## Reading is always on

The host can always look things up: the account and what is left of the limits (`overview`, `mcp_status`), what works on each chain (`chains`), jobs and their outcomes (`jobs`, `job`), prices, tokens and Sato Hub's listings. These tools sign nothing and spend nothing. One of them writes: `reconcile` records what became of spends whose outcome was not known, and changes nothing else. With `sato-agent mcp --read-only` they are the only tools.

## The action tools

The action tools are on from the start, and an action asks for the owner's approval until the owner automates it. The owner turns them off and on in a terminal, not through the host:

```
sato-agent mcp actions off
sato-agent mcp actions on
```

`off` works at once. `on` prints a code, and the same command with `--approve <code>` confirms; it applies at once.

While actions are on the server also lists:

| Tool | What it does |
|---|---|
| `send`, `swap`, `bridge`, `pay`, `checkout`, `giftcard_buy` | spend from the wallet |
| `perps_open`, `perps_close` | open or close a perpetual position on Hyperliquid |
| `exchange_order`, `exchange_cancel` | place or cancel a spot order on the owner's exchange account |
| `auto_pause` | pause one automation rule |

A tool that spends is listed only when the owner chose its module (`sato-agent policy set --modules ...`). `perps_close`, `exchange_cancel` and `auto_pause` only lower what is at risk, so they are listed whenever actions are on.

A spend outside the owner's limits is refused, and the answer names the rule. Where an action needs the owner's approval first, the answer says the owner is needed; it carries no code.

## Preview, then execute

1. Call the tool with its arguments. `dry_run` is true unless you say otherwise: nothing is signed or sent, and the answer has a `job_id`.
2. Call it again with the same arguments, `dry_run: false` and that `job_id`.

A call that already carries the whole instruction needs no preview: give `dry_run: false` and a `job_id` of your own, and it runs in one step, inside the owner's limits.

### What a preview binds

A preview is written to the agent's folder under its `job_id` (`previews/`), so it is still there after the server restarts, and a second server on the same folder sees it. It can be executed for 30 minutes; the answer says until when (`expires_at`). The execute is compared with it before anything is reserved or signed. A better deal passes (a lower price, more received). These are refused, and nothing is signed:

| What changed | Rule |
|---|---|
| the arguments given with this `job_id` | `job_conflict` |
| who is paid (`send`, `pay`, `checkout`, a bridge's recipient) | `payee_changed` |
| a higher price, amount, fee, one-time cost or size | `price_changed` |
| less received, or a worse limit price | `price_bound` |
| the asset, network, product or what is acted on | `job_conflict` |
| the wallet that would sign | `wallet_changed` |
| more than 30 minutes have passed | `preview_expired` |
| the preview is not on record (removed, or made in another folder or mode) | `preview_unknown` |

After a refusal, preview again (the same `job_id` may be used) and execute that.

What each preview holds:

- `send`, `checkout`: the network, asset, recipient and amount. A `checkout` payment request that the merchant's server builds is held to the same payees and no larger amount.
- `pay`: the URL, method, network, digests of the body and headers, and for a `GET` the recipient and price. A `POST` preview asks nothing, so it holds no price or recipient: `max_price` and the owner's limits do.
- `swap`: the network, both assets, the amount, the slippage, Sato Hub's fee, the least received and the one-time cost in SOL (on Solana, a token you buy, or sell for USDC, may have one; a preview that shows none allows none). When the price moves between preview and execute, the swap still runs if the transaction can be built to pay no less than the preview showed (quoted again with less slippage, never more), and is refused with `price_bound` before anything is signed if it cannot.
- `bridge`: both networks, both assets, the amount, the recipient, the fixed fee and what arrives. When the price moves between preview and execute so that less would arrive than the preview showed, the execute is refused with `price_bound` before anything is signed.
- `giftcard_buy`: the network, product, value and top-up number (as a keyed digest). The price is not known at preview; `max_price` and the limits hold it.
- `perps_open`, `perps_close`: the market, side, leverage, size and limit price. The order is never sent at a worse limit than the preview showed.
- `exchange_order`: the portfolio, product, side, limit, size, fee and total.

The job itself is recorded when something is reserved to be signed. The same `job_id` never acts twice: a repeat returns the stored outcome with `existing: true`. A job is its terms, the wallet and practice or real, so the CLI, MCP and Python find the same job however `--practice` or a figure was spelled. If the host stops the server or a call times out, ask `job` with the `job_id` before doing anything else.

What a preview does outside this computer:

- `send`, `checkout`: reads the chain.
- `swap`, `bridge`: reads the chain and asks Sato Hub for a quote. **A quote request is made, and it carries the wallet address** (for a bridge, the addresses on both chains). In practice mode no quote request leaves and no address is sent.
- `pay` with `GET` (the default): sends the request once, unpaid, to read the price the seller asks. That is how an x402 price is learned. A server that asks for no payment answers it and may act on it.
- `pay` with `method: "POST"`: sends nothing, because even an empty POST is a request the server may act on. The answer says `request_made: false` and `price_usd: null` (unknown, not zero). Executing it needs `max_price`.
- `giftcard_buy`: a product and a face value are enough. It does not sign in and makes no invoice. It reads the product only when a saved Bitrefill session allows it. The store's invoice sets the USDC price when you execute.
- `perps_open`, `perps_close`: reads Hyperliquid and shows the order. It does not ask Sato Hub for the plan.

## `max_price`

`pay` and `giftcard_buy` take `max_price`, in dollars: the most this one call may pay. A higher price is refused with the rule `price_over_max` and nothing is signed. It can only narrow what the owner allowed; the owner's limits are checked as well. It is required to execute a `POST` (`max_price_required`), since no preview showed its price. It is not part of the job's terms. A `max_price` given on the preview still applies when the execute gives none; an execute can add one or lower it, never raise it. For a gift card the price is checked after the store has made its invoice and before anything is paid; an invoice that is not paid expires.

`exchange_cancel` and `auto_pause` have no preview: they act at once and take no `job_id`.

## Practice mode

`sato-agent mcp --practice` serves the practice folder: a simulated network and play money. It has its own settings, so actions are turned off and on there separately (`sato-agent mcp actions off --practice`). Every result carries `practice: true`, and the practice banner goes to standard error, never into the protocol.

Reads work, and `send`, swaps on EVM chains and `pay` to a server on this computer act on the simulation. `bridge`, `checkout`, `giftcard_buy`, the perps tools and the exchange tools answer `practice_not_available`. No transaction or order is sent to a real network.

## What is never offered

No tool approves anything, takes an approval code, raises a limit, widens what the agent may do, changes a module or the wallet, resumes a paused rule, shows, backs up or restores a key, or turns actions on. Wallet addresses are shown. Private keys, recovery phrases and API secrets are not part of any tool's answer.

Two things a tool can do that are worth knowing. With actions on, `auto_pause` pauses a rule: it only lowers what is at risk, and only the owner resumes it. `reconcile` records what a spend's own proof shows: it never frees room without proof. Releasing a spend that has no proof (`holds clear`) is an owner command with its own approval and is not a tool.

That is what makes an MCP-only connection the setup where an agent cannot change its own limits: see `docs/restricted-setup.md`.
