# Automation: rules that run without asking

You approve a rule once. After that the kit runs it by itself, inside the limits you already set, with no
further question. A rule is nothing more than a kit command plus when to run it: each run goes through the
same checks, limits, simulation and fee disclosure as the command typed by hand. Automation signs nothing
of its own.

A rule runs only while something runs the kit: `sato-agent auto daemon`, or `sato-agent auto run-due` from
cron ([deploy/README.md](https://github.com/satohubai/sato-agent/blob/v0.7.0/deploy/README.md)). A machine that is off or asleep runs nothing.

`auto run-due` exits 0 when the tick itself completed, even when a rule's run was refused or failed. To know
what happened to each run, read `runs[].state` in its `--json` answer (or `auto runs`), never the exit code alone.

## Who may do what

| Action | Who | Waits 24 hours |
|---|---|---|
| `auto add`, `auto resume` | the owner, with a one-time code | no |
| `auto set` that widens (a higher cap, a later expiry, more runs) | the owner, with a one-time code | yes, like a raised limit |
| `auto set` that narrows, `auto pause`, `auto remove` | anyone using the kit | no |
| `auto list`, `show`, `runs`, `next` | anyone; also as MCP tools | |

A widening that is still waiting is dropped if you use `sato-agent stop`.

A wallet set to ask before every spend (`policy set --approval ask`) cannot have rules that spend: every run
would stop and wait for you. `auto add` says so and adds nothing.

`--dry-run` on `auto add` shows the rule in plain words and adds nothing. `--dry-run` on `auto run-due` shows
what is due and runs nothing.

## The rule types

**recurring**: a command on a schedule.

```sh
sato-agent auto add recurring --do swap --chain base --from USDC --to ETH --amount 10 \
  --schedule "daily at 09:00 America/Chicago" --max-usd-per-day 25 --name "daily ETH"
```

`--do` is one of `swap`, `send`, `pay` (the address to pay is `--url`), `perps-open`, `perps-close`,
`balance`, `overview`, `price`, `changes`, `status`, `history`, `reconcile`. `--skip-check` is not accepted
in a rule.

Schedules: `every 15m`, `every 6h`, `every 2d`; `daily at 09:00 Europe/London`;
`weekly on monday at 14:30 UTC`; or five cron fields with an optional time zone (`"0 9 * * 1-5 Asia/Tokyo"`).
With no zone, UTC. When clocks go forward, a time that does not exist that day runs after the gap; when they
go back, a time that happens twice runs once.

**when**: a condition on something the kit can read starts one command.

```sh
sato-agent auto add when --price ETH --above 5000 --do swap --chain base --from ETH --to USDC --amount 0.05 \
  --once
sato-agent auto add when --balance USDC --chain base --below 20 --do balance --cooldown 6h
sato-agent auto add when --changes --do recommend
```

The condition is `--price <asset>` or `--balance <asset>` with `--above` or `--below`, or `--changes` (Sato
Hub's listings changed; `--slug` narrows it). A `when` rule runs once unless you give `--repeat`; `--once`
says the default out loud, and giving both is refused. A repeating rule waits `--cooldown` (1h unless you
say) between firings. `limit` and `stop` orders always run once. Price conditions use a Chainlink feed read from the chain,
never a venue's own quote; an asset with no such feed is refused when you add the rule. A read that fails is
"not known" and starts nothing.

**limit** and **stop**: a swap when the price reaches a level.

```sh
sato-agent auto add limit --chain base --from USDC --to ETH --amount 50 --max-price 2500
sato-agent auto add stop --chain base --from ETH --to USDC --amount 0.02 --trigger 2000 --min-price 1900
```

A limit order buys at `--max-price` or lower, or sells at `--min-price` or higher. A stop order sells once
the price is at or below `--trigger`, and `--min-price` is the least you will take. The bound is checked
again at execution, as `swap --min-out`: if the least the swap can pay out is under it, nothing is signed,
and the rule waits for the next look. These are not orders resting on an exchange: they happen only when the
kit looks and finds the price there. A price that touches the level between two looks is not acted on. On
Solana a quote that expires before it is signed is rebuilt once, and the rebuilt one is held to the same
bound before anything is signed.

**rebalance**: keep target weights among a chain's stablecoins and majors.

```sh
sato-agent auto add rebalance --chain base --weights USDC=50,ETH=50 --drift 5 --max-swaps 2 \
  --schedule "weekly on monday at 14:00 UTC" --max-usd-per-run 100
```

Nothing happens while every weight is within `--drift` percentage points of its target. Outside that it
makes ordinary swaps, at most `--max-swaps` in a run, and stops at the first that does not succeed.
`--keep-gas` (2 dollars unless you say) of the chain's coin is left out of the count. A balance or price it
cannot read means it does nothing.

**Hyperliquid perps.** `--do perps-open` and `--do perps-close` wrap the kit's commands, which place
immediate-or-cancel orders: filled at once or not at all. The kit places no resting, stop-loss or
take-profit order on Hyperliquid itself, so a perps rule protects a position only while the kit runs and
looks. Venue-native orders would need limit orders that rest and trigger orders, with a way to list, track
and cancel them and to count what they hold against your limits.

## A rule's own caps

On top of the wallet's limits: `--max-usd-per-run`, `--max-usd-per-day` (any 24 hours), `--max-runs` (in all)
and `--expires` (`30d`, or a date). A run that would pass a cap is refused before it starts and recorded as
`capped`. The dollar amount is what the command says it would move, plus Sato Hub's fee where it states one. Past runs count the
same way, from the ledger's amount plus the rate on its row; a swap or bridge row with no rate is counted without it, and
`auto show` says how many there are.

The approval card does not show a `pay` rule's request body or what follows `?` in its link: it gives the size and sha256 of
each. `sato-agent auto show <id>` prints both in full in a terminal, not to an MCP tool.
If it cannot be known and the rule has a dollar cap, the run is refused.

With a dollar cap, a `pay` rule also gives the payment the cap as `--max-price`, and a `swap` or `send` of
`--amount all` runs for the amount its dry run showed, not for whatever the wallet holds a moment later. A
`swap` or `send` of a fixed amount has no dollar ceiling of its own: its cap is checked on the dry run.

What a rule has already spent, and how many runs it has made, are counted from the kit's sealed ledger, by
the job id each run carries. The run log is the record you read; it adds only a run the ledger has no line
for, such as one that ended before it could record a spend.

## Missed runs, failures and unknown results

- A run more than 15 minutes late is recorded as `missed`. After a long stop there is no burst: with
  `--missed skip` (the default) none of them runs; with `--missed run_one`, one does.
- Every run has its own id, written down before the command starts. A scheduled run's id is
  `auto:<rule>:<scheduled time>`; it is given to the command as its `--job-id`, a run with that id is not
  started again, and if it were asked again the command would answer with what became of it and send
  nothing.
- A rule that runs once (`when` without `--repeat`, `limit`, `stop`) spends under one job id from the time
  you add or resume it (`auto:<rule>:once:<that time>`; a number is added after a try that was given back
  with nothing sent). Before it fires, the kit looks for a run since then that finished, was cut off or is
  on the ledger. If there is one, the rule turns itself off instead. A run that was refused, or that failed
  with nothing spent, does not use up its one time. `auto resume` lets it run once more.
- A run cut off part way shows as `unknown` and is not repeated. A payment may have been sent: check
  `sato-agent status` and `sato-agent reconcile`.
- After 3 failures in a row (`--max-failures`) a rule turns itself off and says why. `auto resume` turns it
  on again, with your approval. A price that was not there and a cap that was reached are not failures.

## What is and is not enforced

Enforced, by the command each run executes: your wallet's per-transaction and 24-hour limits, allowed
chains and recipients, the check gate, the stop, the pause and the simulation.

Enforced by automation: a rule's caps, its expiry, one run per scheduled time, no catch-up burst.

`sato-agent stop` means no rule runs. It does not reach what is already at a venue: an order or payment a
rule has already placed or signed can still fill or settle after the kit stops.

The list of rules is sealed: if it is changed outside the kit, nothing runs, and only the owner clears it
with `sato-agent auto remove all`. The run log and the record of each rule's last look are plain files and
are not sealed. A rule's spending and runs are counted from the sealed ledger, so editing the run log does
not get past its caps; a run that never reached the ledger is known only from the log. Your wallet's limits
are kept in the ledger too.

While `auto daemon` runs, it also sends your alerts (`docs/alerts.md`), if you have set any up: what rules
did after each look, and low balances and the daily summary every 15 minutes.

Run one `auto daemon` or cron line for each wallet folder.
