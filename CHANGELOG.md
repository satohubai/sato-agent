# Changelog

Earlier releases are described in README.md under "Upgrading to v0.x".

## v0.6.5 (2026-12-19)

**Perps on Hyperliquid, opt-in for a self-run kit, now run on mainnet** (testnet with `SATO_AGENT_HL_TESTNET=1`): `perps enable | status | revoke | open | close | close-all | orders | positions`, off until the owner sets every perps limit and turns perps on (see README, "Perps on Hyperliquid"). The builder fee approval, the trading key and the notional counted against the perps limits are per network, and `perps enable` asks again on mainnet, the jurisdiction confirmation included: a yes given on testnet does not count there. Not part of the Grok Bot setup; nothing changes for an agent that does not turn perps on.

## v0.6.4 (2026-12-11)

**`join` and `passport issue-claim` print a one-click claim link.**

- **What changed.** Next to the claim code, the kit now prints a link the owner can click: `https://satohub.ai/agents/claim#code=SATO-XXXX-XXXX-XXXX` (on the same Sato Hub host the join is posted to). The owner opens it, signs in on satohub.ai and presses one button to link the passport; typing the code still works as the fallback. `--json` adds `claim_url` next to `claim_code`.
- **What is sent.** Nothing new. The code sits only in the link's fragment (after `#`), which a browser never sends to a server; Sato Hub still receives only the code's digest. The link, like the code, is printed once and never written to a file, the ledger, telemetry or memory.
- **Who it is for.** Anyone who opens the link (or enters the code) within 7 days and signs in becomes the passport's owner, so the kit says to send it only to the owner. A new code that waits 72 hours (a passport with more than one wallet) prints its link too; the link works from the moment the code starts working.

**The owner can end a 24-hour pause early: `sato-agent unpause`.**

- **Why.** The first run of v0.6 on a folder from before v0.6.0 seals its older ledger and pauses spending for 24 hours; so do a `repair` of a spend record that could be missing lines and a `restore` into a new folder. A bot that skipped from v0.5.x straight to v0.6.3 hit that pause and could not pay a $0.10 fee, and the refusal told it there was "nothing to do but wait".
- **What it does.** `unpause` without `--approve` changes nothing: it prints until when spending is paused, why, the wallet, the limits that come into force at once, the 24-hour total and what the code proves, and stops with exit 5 and a one-time code (the kit's usual approval code). The same command with `--approve <code>` ends the pause and records a chained, sealed ledger line (`kind: integrity`, `status: pause_ended`, with the pause it ended, its cause, the code and the limits that came into force). `status` shows `pause ended early: …`; `history` lists pauses and their early ends.
- **The limits in force afterwards.** After the upgrade, the limits this folder's older record shows (the ones the upgrade queued) come into force at once, never looser, and capped at $25 per transaction and $100 per 24 hours (`UNPAUSE_MAX_USD_PER_TX`, `UNPAUSE_MAX_USD_PER_DAY`): a higher recorded limit, or `none`, comes in at the cap and takes full effect at its original time. Chains, recipients (even "any"), swaps, bridges, the slippage cap and swaps per 24 hours come in as recorded; approval, purchases and the Sato Hub check settings never come in early. The kit cannot prove that older record was written by the owner, so the plan lists the limits, says to approve only if you set them yourself, and says the most that can come into force early. Each part is checked on its own and together with what is in force, so nothing comes on without a cap recorded with it, and a v0.1 policy with no chains is held to base and solana. A raise over those limits keeps its own 24 hours. After a restore or a repair, `unpause` only ends the pause: limits set there keep their 24 hours, like any raise.
- **What it never does:** run while anything is frozen (repair first), accept a different or missing wallet, reset or shorten the 24-hour total, or end a later pause. The code shows the owner saw the plan and said yes; an agent that has the code could pass it too, and the plan says so.
- **Pause messages lead with the way out.** Every `spending_paused` refusal, the `status` pause line, and the `repair` and `restore` output now say what started the pause and that the owner can end it now with `unpause`. BOT.md and the skill tell the bot to offer it instead of telling the owner to wait a day, and to read every upgrade note when it skipped versions.
- **Unchanged:** a raise still waits 24 hours (`unpause` ends a pause, never that wait), and an ordinary update of a folder that is already sealed never pauses.

## v0.6.3 (2026-12-07)

**Solana swaps work again. Update if your agent swaps on Solana.**

- **What went wrong.** From about 2026-11-18, almost every Solana swap was refused with `solana_swap.jupiter_instruction_unrecognized`. Jupiter added new trading venues (ScorchV2, GoonFiV4, BisonFi and others) and began routing most swaps through them, USDC <-> SOL included. v0.6.2 carried a copy of Jupiter's program interface from 2026-10-09 that did not know those venues, so it could not read the route and refused it. Nothing was signed and no funds were lost.
- **What changed.** The kit now carries Jupiter's interface as read from the chain on 2026-12-07. When a route goes through a venue newer than the kit, it asks Jupiter for the next best route without that venue (up to three rounds), says so before you approve, and checks that route in full. Every check is unchanged: the exact input, the disclosed Sato Hub fee and its pinned account, the minimum output, the accounts, one route instruction, and nothing signed before approval.
- **Clearer refusals.** An address that is not a token mint (a wallet, a pool or pair address from a DexScreener link, a pump.fun bonding curve, a token account) or a ticker such as `BONK` is now refused with what to pass instead: the token's mint address (the "CA"). A failed simulation now says when it was most likely the price moving past the slippage limit, or too little balance.
- **What is reported.** The small note the kit sends with its next swap quote now also covers a confirmed swap: `exit=0;rules=<chain>_swap.confirmed`. It has the same two fields as before (an exit code and rule ids); no transaction, amount, token or address is added. Errors that used to be reported as a bare `exit=1` now carry a rule id (for example `solana_swap.jupiter_rate_limited`, `solana_swap.no_route`, `solana_swap.jupiter_sim_insufficient_funds`).
- **Update** with the install line in README.md or BOT.md (it names `#v0.6.3`). Your wallet, limits, history and approvals stay as they are.
