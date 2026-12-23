# The owner report

```
sato-agent report                          # the last 7 days, as text
sato-agent report --since 24h
sato-agent report --since 2026-12-01
sato-agent report --since all --format md
sato-agent report --format html --out report.html
sato-agent report --json
```

One summary of the agent for a person:

- what needs you;
- wallet addresses and balances;
- limits, and how much of the 24-hour limit is left;
- what the agent spent, by chain and kind, and each spend with its explorer link;
- refusals by rule;
- pending or held spends, purchases and deliveries, perps orders;
- sales and automation runs, when there are any;
- an **Exchange** part, when this folder has exchange orders: limits, the last 24 hours and the orders, as the kit last recorded them. Exchange dollars are never added to onchain spending;
- fees on swaps, bridges and perps;
- anything that could not be read, and why.

It only looks. It signs nothing, sends nothing and opens no wallet file. `--out` writes a new file, readable by you only,
and never writes over an existing one.

## Reading the numbers

- Balances come from the same reading as `sato-agent overview`, with the time they were read.
- **unknown** means the kit could not tell. It is not zero.
- Chains are not added together, except the line labelled as a stablecoin total. It adds token amounts 1 for 1 and is not a USD price.
- **Fees are estimates**: the fee rate recorded on a ledger line times the size recorded on that line. It is not a reading of what was taken onchain. Lines that record no fee rate (for example Solana swaps) are counted separately and not guessed.
- **Refusals** are kept in the alert log from the version that added it. Earlier refusals are not listed, and neither are refusals from commands that are not spends.

## The HTML file

`--format html` makes one file with its styles inside it. It has no scripts and asks no server for anything, so it can be
opened from disk. Text that came from others (token names, memos, titles) is escaped.

The file holds your wallet addresses and what the agent did. It holds no key and no approval code. Share it with care.
