# Automation: rules that run without asking

You approve a rule once. After that the kit runs it by itself, inside the limits you already set, with no
further question. A rule is nothing more than a kit command plus when to run it: each run goes through the
same checks, limits, simulation and fee disclosure as the command typed by hand. Automation signs nothing
of its own.

A rule runs only while something runs the kit: `sato-agent auto daemon`, or `sato-agent auto run-due` from
cron ([deploy/README.md](https://github.com/satohubai/sato-agent/blob/v0.8.0/deploy/README.md)). A machine that is off or asleep runs nothing.

`auto run-due` exits 0 when the tick itself completed, even when a rule's run was refused or failed. To know
what happened to each run, read `runs[].state` in its `--json` answer (or `auto runs`), never the exit code alone.

## What is capped, and how often rules run

Nothing here is capped unless you cap it: not the number of rules, runs, swaps or failures, and not the
dollars a rule may move. Your wallet's own limits, if you set any, hold for every run.

| What | With nothing set | To set it |
|---|---|---|
| Dollars per run, dollars in any 24 hours | no cap | `--max-usd-per-run`, `--max-usd-per-day` |
| Runs in all, end date | no cap, no end | `--max-runs`, `--expires` |
| Failures in a row before a rule turns itself off | never turns itself off | `--max-failures 5` |
| Wait after a run that was started and failed | 1 minute, doubling up to 1 hour | `--retry-wait 5m`, or `none` |
| Time between two firings of a repeating condition | none: it runs at every look | `--cooldown 1h` |
| Swaps in one rebalance | as many as it needs | `--max-swaps 2` |
| Drift before a rebalance acts | 5 percentage points | `--drift 1` (0 is allowed) |
| Gas coin a rebalance leaves alone | $2 worth | `--keep-gas 10`, or `none` |
| Number of rules | any number | `auto set all --max-rules 50` |

Give these to `auto add`, or change them later for one rule or for every rule they apply to:

```sh
sato-agent auto set <id> --max-usd-per-day 100
sato-agent auto set all --max-failures 5
sato-agent auto set all --max-failures none
```

`none` takes a cap off (for `--retry-wait`, `auto` goes back to the doubling wait).

How often a rule can run depends on what looks at the rules:

- `auto daemon` looks once a minute. If a rule's schedule is faster, such as `every 10s`, it looks that often.
  `auto daemon --every 10s` sets it for all rules, which also makes it notice prices sooner.
- cron cannot start `auto run-due` more than once a minute, so with cron one minute is the shortest.
- Runs are made one after another, so a long one delays the next. When several times of one rule pass in
  the meantime, the latest runs and the others are recorded as `missed`.

Two runs of one rule never overlap, and one scheduled time never spends twice.

## Who may do what

| Action | Who |
|---|---|
| `auto add`, `auto resume` | the owner, with a one-time code |
| `auto set` that widens (a higher cap, a later expiry, more runs) | the owner, with a one-time code |
| `auto set` that narrows, `auto pause`, `auto remove` | anyone using the kit |
| `auto list`, `show`, `runs`, `next` | anyone; also as MCP tools |

Each applies at once. A wallet set to ask before every spend (`policy set --approval ask`) cannot have rules that spend: every run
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

Schedules: `every 30s`, `every 15m`, `every 6h`, `every 2d`; `daily at 09:00 Europe/London`;
`weekly on monday at 14:30 UTC`; or five cron fields with an optional time zone (`"0 9 * * 1-5 Asia/Tokyo"`).
With no zone, UTC. When clocks go forward, a time that does not exist that day runs after the gap; when they
go back, a time that happens twice runs once.

**when**: a condition on something the kit can read starts one command.

```sh
sato-agent auto add when --price ETH --above 5000 --do swap --chain base --from ETH --to USDC --amount 0.05 \
  --once
sato-agent auto add when --balance USDC --chain base --below 20 --do balance --repeat --cooldown 6h
sato-agent auto add when --changes --do recommend
```

The condition is `--price <asset>` or `--balance <asset>` with `--above` or `--below`, or `--changes` (Sato
Hub's listings changed; `--slug` narrows it). A `when` rule runs once unless you give `--repeat`; `--once`
says the default out loud, and giving both is refused. A repeating rule runs at every look while its
condition holds, so one that spends keeps spending until your limits stop it; `--cooldown 1h` puts an hour between firings. `limit` and `stop` orders always run once. Price conditions use a Chainlink feed read from the chain,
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
makes the ordinary swaps it needs (`--max-swaps` caps them), and stops at the first that does not succeed.
A difference under $1 is left alone. `--keep-gas` (2 dollars unless you say) of the chain's coin is left out of the count. A balance or price it
cannot read means it does nothing.

**Hyperliquid perps.** `--do perps-open` and `--do perps-close` wrap the kit's commands, which place
immediate-or-cancel orders: filled at once or not at all. The kit places no resting, stop-loss or
take-profit order on Hyperliquid itself, so a perps rule protects a position only while the kit runs and
looks. Venue-native orders would need limit orders that rest and trigger orders, with a way to list, track
and cancel them and to count what they hold against your limits.

## A rule's own caps

All optional, on top of the wallet's limits: `--max-usd-per-run`, `--max-usd-per-day` (any 24 hours), `--max-runs` (in all)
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

## Flagged trades

Automation asks for no approval, so a run that would need one does not run. That includes a swap or bridge the kit flags as a bad deal
while `--trade-warnings` is `ask` (the default): the run is recorded as `needs_approval`, with the warnings and the setting that
changes it. After `sato-agent policy set --trade-warnings auto` such a run goes ahead, and the warnings are kept in its record.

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
- After a run was started and failed, the rule stays on and waits before its next try: 1 minute, then twice
  as long each time, up to 1 hour, until one succeeds. A failed try can cost network fees, which is why it
  waits. `auto runs` shows the failure and the time of the next try, and it goes to your alert channel if you
  set one up. `--retry-wait none` turns the wait off. Times on the schedule that pass while a rule waits are
  recorded as `missed`.
- With `--max-failures <n>` the rule turns itself off after that many failures in a row and says why. `auto
  resume` turns it on again, with your approval.
- A run turned down before it starts (a limit, a price that was not there, a cap that was reached) costs
  nothing and does not make the rule wait. The same answer again is recorded once an hour.
- A command that is still working when its `auto run-due` was cut off holds back that rule's next run until
  it ends.

## Rules saved by version 0.7.4 or older

They keep running. Those versions turned a rule off after 3 failures, waited 1 hour between firings and made
at most 3 swaps in a rebalance when you had chosen nothing, and saved those numbers as if you had. A different
number can only be yours, so it stays. Where the saved number is the same, the file cannot tell whose it is:
it stays too, and `auto show <id>` says so and gives the command that removes it, for example
`sato-agent auto set <id> --max-failures none`. The 1 hour wait on `limit` and `stop` orders was never a
choice, so it no longer applies. A change that was still waiting out 24 hours applies at the next look,
unless you ran `sato-agent stop` in between.

## What is and is not enforced

Enforced, by the command each run executes: the limits, chains and recipients you set, the check gate,
the stop and the simulation.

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
