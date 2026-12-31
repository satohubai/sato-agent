# Chains

What the command-line kit does on each chain. `sato-agent chains` (or `chains --json`) prints the same thing from the code
(`src/coverage/chains.js`); where this page and the command differ, the command is right.

With no chain list, every chain is open. A list set with `sato-agent policy set --chains` limits the agent to those chains. A wallet whose
list was set before Ethereum and Optimism were added does not get them by itself: adding a chain lets the agent do more, so it is your
choice and is logged as a raise. All EVM chains use the same address.

## What is on

| Capability | Base | BNB Chain | Arbitrum | Polygon | Ethereum | Optimism | Solana |
|---|---|---|---|---|---|---|---|
| balances, `send`, `fund`, `overview`, `report`, practice | yes | yes | yes | yes | yes | yes | yes |
| `swap` | yes | yes | yes | yes | yes | yes | yes |
| x402 payments | yes | no | yes | yes | no | no | yes |
| `bridge` from | yes | no | yes | yes | yes | yes | no |
| `bridge` to | yes | yes | yes | yes | yes | yes | yes |
| payment links | yes | yes | yes | yes | no | no | yes |
| gift cards | yes | no | yes | yes | no | no | no |
| Amazon orders | yes | no | no | no | no | no | yes |
| ERC-8004 registration | yes | yes | yes | yes | no | no | no |
| price preview | yes | no | no | no | no | no | no |
| funding a perps venue | no | no | no | no | no | no | no |

Why a capability is off is part of the matrix, and a command that refuses says it. On Ethereum and Optimism:

- **Swaps and bridges** are on (since v0.7.3), with the same checks, fees and receipts as on the other EVM chains. Small
  swaps on both chains, and a bridge from Ethereum to Optimism, have been run live.
- **A bridge from them sends USDC or ETH**, as from the other EVM chains (ETH not from Polygon). To move USDT, swap it to USDC first.
- **x402, payment links, gift cards, Amazon orders, ERC-8004.** Not supported in this version.

## Swaps under one set of limits

A limit is counted across all your chains together, not per chain. Set any of them, or none:

```
sato-agent policy set --chains base,arbitrum --per-tx <usd> --per-day <usd>
sato-agent swap --chain base --from USDC --to ETH --amount <n> --dry-run
sato-agent swap --chain base --from USDC --to ETH --amount <n>
sato-agent status
```

- `--per-day` is the last 24 hours. A swap on Base and a swap on Arbitrum draw on the same figure; `status` shows what was spent.
- A swap over a limit is refused (exit 3) with the rule, what was already spent and, for the daily limit, when room frees up. A
  chain that is not in `--chains` is refused too.
- `--per-tx none`, `--per-day none` and `--chains all` remove them. Every change takes effect at once.
- A trade between two tokens with no known price cannot be counted in dollars; with a dollar limit set, the kit asks first.

To watch it refuse with play money, run the same commands with `--practice` after `sato-agent practice start --practice`
([First task, no funds](practice.md#first-task-no-funds)). With `--per-day 30`, a $20 swap on Base goes through and a second $20
swap on Arbitrum is refused.

## Solana

Solana has its own address and key, separate from the one EVM address. Fund it with USDC on Solana and a little SOL for fees.

```
sato-agent init
sato-agent balance --chain solana
sato-agent swap --chain solana --from USDC --to SOL --amount <n> --dry-run
sato-agent send --chain solana --to <wallet address> --amount <n> --dry-run
sato-agent pay <url> --chain solana --dry-run
```

- **Works:** balances, `send` (SOL, USDC or any token, to wallet addresses only), swaps through Jupiter, x402 payments in USDC,
  Solana Pay requests, receiving a bridge from another chain, and Amazon orders when Sato Hub has switched orders on.
- **Does not:** a bridge out of Solana (move funds off it with `send`, to a Solana address), gift cards, ERC-8004 registration,
  price preview.
- **Practice mode** simulates sends, and x402 payments to a server on your own computer. It does not simulate Solana swaps: they
  are refused with `practice_not_available`, so a Solana swap cannot be tried without real funds.
- A swap that buys a token, or sells it for USDC, can carry a one-time cost in SOL; the preview shows it.
- The kit uses a public RPC. Set your own with `SATO_AGENT_SOLANA_RPC`.
- "Yes" in these tables means the kit has the code and its tests run it against stand-ins. [coverage.md](coverage.md) says what
  has been run live.

## Tokens

Read on 2026-12-23. Every symbol and number of decimals was also read from the chain (`eth_call`).

| Chain | Token | Address | Decimals | Source |
|---|---|---|---|---|
| Ethereum | USDC | `0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48` | 6 | https://developers.circle.com/stablecoins/usdc-contract-addresses |
| Ethereum | USDT | `0xdAC17F958D2ee523a2206206994597C13D831ec7` | 6 | https://tether.to/en/supported-protocols |
| Ethereum | WETH | `0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2` | 18 | the contract itself; also https://static.optimism.io/optimism.tokenlist.json |
| Optimism | USDC (Circle) | `0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85` | 6 | https://developers.circle.com/stablecoins/usdc-contract-addresses |
| Optimism | USDT (USDT0) | `0x01bFF41798a0BcF287b996046Ca68b395DbC1071` | 6 | https://docs.usdt0.to/technical-documentation/developer/usdt0-deployments; read onchain on 2026-12-27 |
| Optimism | USDC.e (bridged) | `0x7F5c764cBc14f9669B88837ca1490cCa17c31607` | 6 | https://static.optimism.io/optimism.tokenlist.json |
| Optimism | WETH | `0x4200000000000000000000000000000000000006` | 18 | the chain's own contract; also the same token list |

- **USDC.e is not USDC.** It is a bridged token; `--asset USDC` never means it. A send of it counts 1:1 against the USD limits, as
  Arbitrum's USDC.e does.
- **Not pinned, so a send of one has no price and is not counted by the USD limits** (if you set a USD limit, the kit asks first unless
  `--trade-warnings auto`; a `--unit-cap` can bound it): DAI, USDS, and wrapped BTC (WBTC, cbBTC) on either chain.
- **USDT on Ethereum** is an older token: `transfer` and `approve` return nothing, and it refuses to change a non-zero allowance to another
  non-zero amount. Sends handle the empty return. A swap from USDT with an older approval still open sets it to 0 first, then approves
  the amount (two transactions, both shown). The bridge never approves USDT.

Price feeds (Chainlink): ETH/USD on Ethereum `0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419`; ETH/USD on Optimism
`0x13e3Ee699D1909E989722E753853AE30b17e08c5` with the sequencer uptime feed `0x371EAD81c9102C9BF4874A9075FFFf170F2Ee389`
(https://docs.chain.link/data-feeds/l2-sequencer-feeds).

## Public RPC endpoints

Set your own with `SATO_AGENT_ETHEREUM_RPC` or `SATO_AGENT_OPTIMISM_RPC` (one URL, or several separated by commas). A send is simulated
with `eth_simulateV1` first; where the endpoint in use cannot answer it, the send is refused (`simulation_unavailable`) and nothing is
signed. Every endpoint is asked its chain id before use, and one that answers as another chain is skipped.

One read-only probe from one Mac on 2026-12-23. It says what answered then, not what an endpoint will do later.

| Endpoint | `eth_simulateV1` | In the kit's list | Notes |
|---|---|---|---|
| `ethereum-rpc.publicnode.com` | answered | yes, first | terms allow automated use; it may rate limit |
| `eth.drpc.org` | did not answer | yes, second | used when the first one fails for other reads |
| `1.rpc.thirdweb.com` | answered | no | keyless terms could not be read |
| `eth.llamarpc.com`, `rpc.mevblocker.io`, `mainnet.gateway.tenderly.co` | did not answer | no | |
| Blast API | connection failed | no | possibly the network the probe ran on |
| Flashbots, Nodies | method not allowed | no | |
| `optimism-rpc.publicnode.com` | answered | yes, first | |
| `mainnet.optimism.io` | answered | yes, second | strictly rate limited, "not for production" (docs.optimism.io) |
| `optimism.drpc.org` | answered | yes, third | |
| `1rpc.io/op` | answered | no | rate limited |

On Ethereum only one listed endpoint answered the simulation, so when it is down or rate limiting, sends there are refused. A keyed
endpoint of your own is the dependable choice.

## POL on Polygon

POL also answers at a token-style address, `0x0000000000000000000000000000000000001010`. On Polygon only, `send`, `swap` and `token`
read that address as the chain's own coin: priced, counted against the USD limits and sent as a native transfer. Sending POL **to**
that address is refused. On every other chain it is an ordinary address.

## Network fees and your limits

**Gas is not counted in the USD limits**, on any chain. The per-transaction and rolling 24-hour limits count what is sent or swapped. It
is larger on Ethereum, where the network fee of a small send can be larger than the send itself. Selling USDT there can take up to four
transactions (an approval of 0, the approval, the swap and a reset of the approval), and the fee estimate shown covers the swap. To bound
what each transaction may cost, set `--max-gas-usd-per-tx` (below).

- A send's and an EVM swap's dry run and plan show the most its network fee can come to, in the coin and in USD (`gas_estimate` in `--json`; `usd` is null
  when there is no price).
- **Base and Optimism** charge a second fee, for posting data to Ethereum (the L1 data fee). The kit asks the chain's GasPriceOracle
  (`getL1Fee` at `0x420000000000000000000000000000000000000F`) for it, for the unsigned transaction, and adds it. There `gas_estimate`
  also has `execution_native`, `execution_usd` and `l1_data_fee`. The L1 part is what the oracle quotes at that moment, not a ceiling:
  it can differ by the time the transaction is included. If it cannot be read, `native`, `usd` and `l1_data_fee` are null, the dry run
  says it was not read, and with a cap set nothing is signed. The operator fee the OP stack allows a chain to set is not read.
- **Arbitrum's** node estimate (`eth_estimateGas`) already includes its L1 part, so nothing extra is read: a send's figure, and the
  cap check at signing, use that estimate. A swap's preview figure on Arbitrum comes from the kit's simulation, which does not see that
  part, so it can be lower than what is signed.
- **Optional cap:** `sato-agent policy set --max-gas-usd-per-tx <usd|none>`. It applies to every EVM transaction the kit signs, on every
  EVM chain. Over the cap, or when the USD figure cannot be worked out, nothing is signed. Every change to it applies at once; raising
  or removing it is logged as a raise. Unset (the default), there is no cap. The reset that sets an allowance back to 0 after a swap
  or bridge is not held by it; the approval of 0 sent before a new approval is.
- A swap or bridge is one or more transactions (any approval, then the trade), and the cap is applied to each one as it is signed: an
  approval can go through and the trade then be refused if fees rose in between. The allowance is then handled as after any failed trade.
