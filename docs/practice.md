# Practice mode

Try the kit before you fund anything. Practice mode gives you a separate folder with a throwaway wallet, play money and a
simulated network. Payments and chain calls are simulated: no transaction is sent to a real network and no real money moves.
Read-only Sato Hub lookups (`search`, `preflight`, `research` and the like) do go out to satohub.ai.

```
sato-agent practice start      # make the practice folder
sato-agent practice status     # addresses, play balances, limits
sato-agent practice reset      # start over
sato-agent practice stop       # remove it
```

Add `--practice` to any command to use the practice folder, or set `SATO_AGENT_PRACTICE=1`:

```
sato-agent send --practice --chain base --to 0x1111111111111111111111111111111111111111 --amount 5
sato-agent swap --practice --chain base --from USDC --to ETH --amount 20
sato-agent report --practice
```

## First task, no funds

Two swaps and one refusal, on a machine with no wallet. Nothing to fund, no account, no key to paste. You need Node 20.18 or
newer. `npx` downloads the kit from npm the first time.

Run these in order, each with `--practice`:

```
npx -y sato-agent@0.8.0 practice start --practice
npx -y sato-agent@0.8.0 swap --practice --chain base --from USDC --to ETH --amount 20
npx -y sato-agent@0.8.0 swap --practice --chain arbitrum --from USDC --to ETH --amount 20
npx -y sato-agent@0.8.0 swap --practice --chain base --from USDC --to ETH --amount 120
npx -y sato-agent@0.8.0 report --practice
```

`practice start` comes first. Without it, `swap --practice` stops with `no wallet yet: run `sato-agent init` first`: do not run
`init` for this, run `practice start`.

The third swap is meant to fail. Practice starts with a limit of $100 per transaction (a practice setting only; a real folder has
no limit until you set one), so $120 is refused and the command ends with exit code 3.

Practice covers part of the kit only: swaps on Solana, perps, bridges, gift cards and registration are among what it leaves
out, and the whole list is in [What works and what does not](#what-works-and-what-does-not). A command practice does not have is
refused; it never falls back to a real network. If you leave `--practice` off, the command is for your real folder.

### What you see

Output of the published 0.8.0 package from an empty profile. Addresses, transaction ids, job ids, times and the folder path are
shortened or replaced.

```
$ npx -y sato-agent@0.8.0 practice start --practice
Practice folder ready.
Folder: ~/.sato-agent/practice
Play money on a simulated network. Never send real money to these addresses.
EVM address: 0x<practice EVM address>
Solana address: <practice Solana address>
Limits: $100 per transaction, $500 per 24 hours (change them with `policy set --practice`, as for real).
Play balances:
  base: 0.05 ETH, 1000 USDC
  bnb: 0.2 BNB, 1000 USDT
  arbitrum: 0.05 ETH, 1000 USDC
  polygon: 100 POL, 1000 USDC
  ethereum: 0.05 ETH, 1000 USDC
  optimism: 0.05 ETH, 1000 USDC
  solana: starts with 1 SOL and 1000 USDC (`balance --practice --chain solana`)
Practice prices are fixed, not market prices: ETH $2500, BNB $600, POL $0.25, SOL $150, BTC $90000.
Add --practice to any command to use this folder.

$ npx -y sato-agent@0.8.0 swap --practice --chain base --from USDC --to ETH --amount 20
PRACTICE MODE: simulated network and play money. Nothing here is real. Never send real funds to these addresses.
Base swap via practice: sell 20 USDC for about 0.008 ETH (at least 0.00796, slippage 50 bps)
Slippage used: 50 bps (picked for this trade: 50 bps between major assets). Add --slippage-bps <n> to choose another (1 to 9999).
There is no independent price for this pair right now, so the quote is not checked against one.
Held to your limits as $20 (from the USDC amount).
Sato Hub fee: none on this swap. Practice mode: no fee is taken, nothing is real.
PRACTICE QUOTE: a fixed practice price, not a market quote. No venue and no Sato Hub were asked, and a real swap pays Sato Hub's fee on top.
The kit's own simulation passed: {"network":"practice"}
Swapped. practice://base/tx/0x<transaction id>
Received 0.008 ETH.
Job: job_<id>

$ npx -y sato-agent@0.8.0 swap --practice --chain arbitrum --from USDC --to ETH --amount 20
PRACTICE MODE: simulated network and play money. Nothing here is real. Never send real funds to these addresses.
Arbitrum swap via practice: sell 20 USDC for about 0.008 ETH (at least 0.00796, slippage 50 bps)
Slippage used: 50 bps (picked for this trade: 50 bps between major assets). Add --slippage-bps <n> to choose another (1 to 9999).
There is no independent price for this pair right now, so the quote is not checked against one.
Held to your limits as $20 (from the USDC amount).
Sato Hub fee: none on this swap. Practice mode: no fee is taken, nothing is real.
PRACTICE QUOTE: a fixed practice price, not a market quote. No venue and no Sato Hub were asked, and a real swap pays Sato Hub's fee on top.
The kit's own simulation passed: {"network":"practice"}
Swapped. practice://arbitrum/tx/0x<transaction id>
Received 0.008 ETH.
Job: job_<id>

$ npx -y sato-agent@0.8.0 swap --practice --chain base --from USDC --to ETH --amount 120
PRACTICE MODE: simulated network and play money. Nothing here is real. Never send real funds to these addresses.
REFUSED max_usd_per_tx: $120 is over the owner's limit of $100 per transaction. The owner set this limit, and only the owner decides whether it changes. To change it: `sato-agent policy set --per-tx <usd>`. To remove it: `sato-agent policy set --per-tx none`
$ echo $?
3

$ npx -y sato-agent@0.8.0 report --practice
PRACTICE MODE: simulated network and play money. Nothing here is real. Never send real funds to these addresses.
PRACTICE (simulated network, play money). Sato Agent report, made <time>, covering from <time>

Needs you
  Nothing open was found in what could be read.

Wallet
  EVM address: 0x<practice EVM address>
  Solana address: <practice Solana address>

Balances, read <time>
  Chain | Gas | Stablecoins | Other tokens
  Arbitrum | 0.05799838 ETH | 980 USDC, 0 USDT, 0 USDC.e, 0 DAI, 0 USDS | -
  Base | 0.057998378 ETH | 980 USDC, 0 USDbC, 0 DAI, 0 USDT, 0 USDS | -
  BNB Chain | 0.2 BNB | 1000 USDT, 0 USDC, 0 BUSD, 0 FDUSD, 0 DAI, 0 USD1 | -
  Ethereum | 0.05 ETH | 1000 USDC, 0 USDT | -
  Optimism | 0.05 ETH | 1000 USDC, 0 USDT, 0 USDC.e | -
  Polygon | 100 POL | 1000 USDC, 0 USDT, 0 USDC.e, 0 DAI | -
  Solana | 1 SOL | 1000 USDC, 0 USDT, 0 PYUSD | -

Stablecoins, all chains read
  stablecoins, all chains read (token amounts added 1 for 1; not a USD price): 6960

Limits
  Limits set: yes
  Per transaction: $100
  Per 24 hours: $500; used $40, left $460

What the agent did, by chain and kind
  Chain | Kind | Outcome | Count | USD | With no price
  arbitrum | swap | done | 1 | $20 | 0
  base | swap | done | 1 | $20 | 0

Each spend
  Time | Kind | Chain | Amount | To | USD | Status | Transaction
  <time> | swap | base | 20 USDC to ETH | 0x<router> | $20 | confirmed | practice://base/tx/0x<transaction id>
  <time> | swap | arbitrum | 20 USDC to ETH | 0x<router> | $20 | confirmed | practice://arbitrum/tx/0x<transaction id>

Refused
  No refusal is in the alert log for this window. Refusals are kept from the version that added this log.

Pending or held
  Nothing is pending in the ledger.

Purchases and deliveries (all in the ledger)
  None.

Perps orders
  None.

Fees on swaps, bridges and perps that went through (estimate: recorded rate times recorded size)
  Time | Chain | Kind | Sato Hub rate (bps) | Estimate | Other fee recorded
  <time> | base | swap | unknown | unknown | -
  <time> | arbitrum | swap | unknown | unknown | -

Fees by chain
  base: about $0 in Sato Hub fees over 0 spends; 1 more could not be estimated
  arbitrum: about $0 in Sato Hub fees over 0 spends; 1 more could not be estimated
  2 of them have no Sato Hub fee rate on their ledger line, so this report cannot say what was charged on them.
```

Two things to know about this output. The `To change it` line leaves out `--practice`: add it, or the command changes your real
limits. The report does not list the refused $120 under `Refused`; the refusal is what the third command printed.

Start again with `npx -y sato-agent@0.8.0 practice reset --practice`, or remove the folder with `practice stop --practice`.

## What you get

- A folder of its own: `practice/` inside the kit's folder (`~/.sato-agent/practice`). It has its own wallet, record, limits and
  stop. Your real folder is not read or changed.
- Play money on every chain: 1000 of the chain's default stablecoin, and some of its coin for gas (0.05 ETH, 0.2 BNB, 100 POL,
  1 SOL).
- On Base and Optimism each practice transaction also costs a fixed, made-up L1 data fee of 0.000000001 ETH, shown and capped as
  the real one is (`docs/chains.md`).
- Starting limits of $100 per transaction and $500 per 24 hours, set for the practice folder only. Change or remove them with
  `policy set --practice`, exactly as for real; every change takes effect at once.
- Fixed practice prices, not market prices: ETH $2500, BNB $600, POL $0.25, SOL $150, BTC $90000.

Limits, the stop, job ids, approvals and the signer's checks behave as they do for real, so what you learn here carries over.

## What works and what does not

| Works | Not available in practice |
| --- | --- |
| `send` on every chain (coin and stablecoins) | perps and exchange orders (nothing simulates the venue) |
| `swap` on the EVM chains: coin, stablecoins, wrapped BTC, at the fixed practice price | swaps on Solana, and swaps of any other token |
| `pay` to a server on your own computer (for example a test seller on `127.0.0.1`), in USDC (tested with sellers on Base and on Solana) | paying a server elsewhere, gift cards, shop orders, checkouts |
| `balance`, `status`, `history`, `overview`, `report`, `policy`, `stop` | bridges, registration, Passport, Points, referral names, extensions, selling, backup, restore, outside signers |

A real swap pays Sato Hub's fee. The practice swap takes none, and says so.

## What keeps practice and real apart

- The network is simulated inside the kit. Real RPC addresses are not used, whatever you have set.
- Every other request is held to a short list: servers on your own computer, and the read-only Sato Hub lookups the kit's commands make. Your practice
  addresses are not sent to Sato Hub, so the recipient check reads "not run in practice mode". If you set the check gate to
  refuse when the check is unavailable, it refuses here too.
- No alerts are sent for practice activity.
- A practice wallet is marked, in its file and in the folder's seal. Its key is not used outside a practice folder, and a
  practice folder does not use any other wallet. Never send real funds to a practice address.
