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

## What you get

- A folder of its own: `practice/` inside the kit's folder (`~/.sato-agent/practice`). It has its own wallet, record, limits and
  stop. Your real folder is not read or changed.
- Play money on every chain: 1000 of the chain's default stablecoin, and some of its coin for gas (0.05 ETH, 0.2 BNB, 100 POL,
  1 SOL).
- On Base and Optimism each practice transaction also costs a fixed, made-up L1 data fee of 0.000000001 ETH, shown and capped as
  the real one is (`docs/chains.md`).
- Starting limits of $100 per transaction and $500 per 24 hours. Change them with `policy set --practice`, exactly as for real:
  a raise still waits 24 hours. The one exception is `mcp actions on --practice`, which takes effect at once.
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
