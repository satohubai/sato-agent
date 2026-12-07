# Changelog

Earlier releases are described in README.md under "Upgrading to v0.x".

## v0.6.3 (2026-12-07)

**Solana swaps work again. Update if your agent swaps on Solana.**

- **What went wrong.** From about 2026-11-18, almost every Solana swap was refused with `solana_swap.jupiter_instruction_unrecognized`. Jupiter added new trading venues (ScorchV2, GoonFiV4, BisonFi and others) and began routing most swaps through them, USDC <-> SOL included. v0.6.2 carried a copy of Jupiter's program interface from 2026-10-09 that did not know those venues, so it could not read the route and refused it. Nothing was signed and no funds were lost.
- **What changed.** The kit now carries Jupiter's interface as read from the chain on 2026-12-07. When a route goes through a venue newer than the kit, it asks Jupiter for the next best route without that venue (up to three rounds), says so before you approve, and checks that route in full. Every check is unchanged: the exact input, the disclosed Sato Hub fee and its pinned account, the minimum output, the accounts, one route instruction, and nothing signed before approval.
- **Clearer refusals.** An address that is not a token mint (a wallet, a pool or pair address from a DexScreener link, a pump.fun bonding curve, a token account) or a ticker such as `BONK` is now refused with what to pass instead: the token's mint address (the "CA"). A failed simulation now says when it was most likely the price moving past the slippage limit, or too little balance.
- **What is reported.** The small note the kit sends with its next swap quote now also covers a confirmed swap: `exit=0;rules=<chain>_swap.confirmed`. It has the same two fields as before (an exit code and rule ids); no transaction, amount, token or address is added. Errors that used to be reported as a bare `exit=1` now carry a rule id (for example `solana_swap.jupiter_rate_limited`, `solana_swap.no_route`, `solana_swap.jupiter_sim_insufficient_funds`).
- **Update** with the install line in README.md or BOT.md (it names `#v0.6.3`). Your wallet, limits, history and approvals stay as they are.
