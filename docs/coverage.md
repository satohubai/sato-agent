# What the kit covers

As of 2026-12-27, version 0.7.2. "Yes" means the kit has the code for it and tests run it against stand-ins on the test
computer. It does not say that a given service, network or host was used. `test/coverage-doc.test.js` holds the two generated
tables below to the code.

## Chains

From `src/coverage/chains.js`. `sato-agent chains` prints the same, with the reason for each "no".

| Capability | Base | BNB Chain | Arbitrum | Polygon | Ethereum | Optimism | Solana |
|---|---|---|---|---|---|---|---|
| `balances` | yes | yes | yes | yes | yes | yes | yes |
| `send` | yes | yes | yes | yes | yes | yes | yes |
| `fund` | yes | yes | yes | yes | yes | yes | yes |
| `overview` | yes | yes | yes | yes | yes | yes | yes |
| `report` | yes | yes | yes | yes | yes | yes | yes |
| `practice` | yes | yes | yes | yes | yes | yes | yes |
| `swap` | yes | yes | yes | yes | yes | yes | yes |
| `x402` | yes | no | yes | yes | no | no | yes |
| `bridge_from` | yes | no | yes | yes | no | no | no |
| `bridge_to` | yes | yes | yes | yes | no | no | yes |
| `payment_links` | yes | yes | yes | yes | no | no | yes |
| `giftcards` | yes | no | yes | yes | no | no | no |
| `amazon` | yes | no | no | no | no | no | yes |
| `erc8004` | yes | yes | yes | yes | no | no | no |
| `perps_funding` | no | no | no | no | no | no | no |
| `price_preview` | yes | no | no | no | no | no | no |

`swap` on Ethereum and Optimism is built and unit-tested, not yet run live. Ethereum's USDT can be bought and sent, not yet swapped
from.

`amazon` also needs Sato Hub to have switched orders on (`order --available`). `perps_funding` is moving money to a perps venue:
the kit does not do it, the owner deposits there by hand. Perps orders on Hyperliquid are a separate, opt-in part of the kit.

## Sato Hub tools

From `src/hub/coverage.js`: the tools of Sato Hub's public MCP server that a command of this kit asks.

| Hub tool | Kit command |
|---|---|
| `onchain_agent_search_resources` | `search` |
| `onchain_agent_get_resource` | `resource` |
| `onchain_agent_search_skills` | `skills` |
| `onchain_agent_preflight` | `preflight` |
| `onchain_agent_get_deploy_spec` | `install-steps` |
| `onchain_agent_build_plan` | `plan` |
| `onchain_agent_search_agents` | `agents` |
| `onchain_agent_get_changes` | `changes` |
| `onchain_agent_find_x402_service` | `find-service` |
| `onchain_agent_recommend_stack` | `recommend` |
| `onchain_agent_check_install` | `check` |
| `onchain_agent_resolve_token` | `token` |
| `onchain_agent_get_metrics` | `research market` |
| `onchain_agent_get_agent_economy` | `research economy` |
| `onchain_agent_get_trend` | `research trend` |
| `onchain_agent_get_chain_card` | `research chain` |
| `onchain_agent_get_contract_facts` | `research contracts` |
| `onchain_agent_explain_number` | `research number` |

The Hub's tools that write (swap, route, create, register, join, passport, submit, watch) are not offered through these commands.
Its other reading tools have no command yet.

## Wallets and accounts

| Kind | State |
|---|---|
| The kit's own wallet, in `wallet.json` | Default. Tests run it with fake chains |
| The same wallet's keys in the macOS or Linux keychain | Preview: tested against a stand-in |
| Coinbase Developer Platform wallet | Preview: tested against a stand-in |
| Privy wallet | Preview: tested against a stand-in |
| Turnkey wallet | Preview: tested against a stand-in |
| Phone wallet over WalletConnect | Preview: tested against a stand-in |
| Your own external signing command | Preview: tested with a local script |
| Coinbase Advanced Trade account (exchange orders, not a wallet) | Preview: tested against a stand-in |

## Extensions

| Kind | State |
|---|---|
| Another MCP server over HTTPS (`ext add --url`) | Tests run it against a local stand-in server |
| A program on this computer (`ext add --command`) | Preview, without isolation: off unless the owner sets `SATO_AGENT_EXT_LOCAL=1`. It runs with your own access to files and network |

## AI tools and frameworks

The command line prints JSON with `--json`, and `sato-agent mcp` speaks MCP over standard input and output (the tests drive it
with the MCP SDK's client). Neither fact says that a given host works.

| Host or framework | State |
|---|---|
| Grok Bot | not yet tested on this host |
| Claude Code | not yet tested on this host |
| Claude Desktop | not yet tested on this host |
| Codex | not yet tested on this host |
| Cursor | not yet tested on this host |
| ChatGPT | not yet tested on this host |
| OpenClaw | not yet tested on this host |
| Hermes-style runners | not yet tested on this host |
| Local models | not yet tested on this host |
| Vercel AI SDK | not yet tested on this host |
| Coinbase AgentKit | not yet tested on this host |
| LangChain | not yet tested on this host |
| OpenAI Agents SDK | not yet tested on this host |
| Solana Agent Kit | not yet tested on this host |
