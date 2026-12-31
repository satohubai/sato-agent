# Changelog

Earlier releases are described in README.md under "Upgrading to v0.x".

## v0.8.1 (2026-12-31)

No change to trading. Nothing to do after upgrading.

### Fixed

- **In practice mode, the commands the kit suggests keep `--practice`.** A refusal over a limit named `sato-agent policy set` without
  the flag, which changes your real limits, and with no practice folder yet the kit said to run `sato-agent init`, which makes a real
  wallet. It now names `policy set ... --practice` and `practice start`. The command an MCP tool gives you to approve a practice
  action is one the terminal accepts, and a practice server's tool list says which tools practice does not have.
  `settings show --practice` printed the command that removes your real folder's referral name; it now names the practice one.

- **The guides no longer have an owner paste a backup into chat.** A backup holds the wallet's keys, and a chat keeps what is typed in
  it. The skill, BOT.md and README.md now say to restore from a file (`restore --from <file>`) or in the owner's own terminal. The
  command itself has not changed.

### Added

- **A server started without `mcp` says so.** If a host's config runs `sato-agent` with no command, one line on stderr says to add
  `mcp`.
- **The skill file covers all seven chains**, with practice commands you can run as written.
- **A first task with no funds and an MCP quickstart**: [docs/practice.md](docs/practice.md) and [docs/mcp.md](docs/mcp.md).

## v0.8.0 (2026-12-30)

### Changed

- **Limits are optional.** A new agent can trade as soon as its wallet is funded. With no limits set, the kit holds no spend back for
  its size, and every supported chain is open. Set any limit at any time with `policy set`: per transaction, per 24 hours, trades per
  day, chains, recipients. A limit you set still refuses whatever goes over it, on every command.
- **Nothing waits.** Raising or removing a limit, adding a chain, and turning swaps, bridges, modules or MCP actions on take effect at
  once. Before, each waited 24 hours. A raise an older version had left waiting applies the first time this version runs. What needed
  the owner's one-time approval code still does.
- **No pauses.** Spending no longer pauses after an upgrade, `repair`, `restore` or `init --import`, and the lower cap that followed an
  early `unpause` is gone. `unpause` stays, and says there is nothing to unpause.
- **Swaps and bridges are on unless the owner turned them off.** An agent set up before swaps or bridges existed no longer needs to
  turn them on.
- **A purchase, gift card or x402 payment with no `--chain` and no chain list uses Base.** Before, it asked for a chain list first.
- **A trade that looks like a bad deal is flagged, and you choose.** High slippage, a quote far from the market price, a stablecoin off
  its dollar, a token that may be hard to sell: the kit shows what it found and asks. Before, it refused many of these. To let flagged
  trades go ahead with the warning shown, run `policy set --trade-warnings auto`.
- **Any token for any token.** The kit now swaps one token straight for another, a wrapped BTC for a token, and coins such as ETH for
  cbBTC. Before, one side had to be a stablecoin or the chain's coin. When neither side has a known price, your dollar limits cannot
  count the trade; if you set one, the kit asks first.
- **Sato Hub's fee never stops a trade.** Before, a swap or bridge with a missing or short fee was refused. It now goes ahead with a
  note. A fee above the published rate, or paid to an address that is not Sato Hub's, is a high warning and you choose; your yes
  covers the rate shown and nothing higher. So is an answer whose signature the kit cannot confirm. The same goes for perps: the order pays only Sato Hub's own address, and at most the
  published 0.05%. What the kit reads in the transaction itself still has to match the trade.
- **The kit says when a newer version is out.** `balance` asks npm for the newest version and prints one line with the install
  command. It installs nothing, and `SATO_AGENT_UPDATE_CHECK=off` turns it off. BOT.md now has a bot offer the update to its owner.
- **Sato Hub's own simulation is no longer required.** When Sato Hub could not simulate a trade, the kit says so and goes on with its
  own simulation. Before, it refused.
- **No slippage ceiling.** Before, the kit stopped at 5% whatever you set.
- **A bridge or a send is flagged in the same way, not refused.** That covers a bridge that costs too much and a send with no known
  price. A send with no known price is not counted by your dollar limits. If you have set one, the kit asks first. `status`, `overview`
  and `report` say how many such spends the 24-hour total leaves out (`unpriced_24h` with `--json`).
- **Automations have no built-in caps.** A rule can run as often as you like, make as many swaps as it needs, and stays on after
  failures. Before, a rule stopped after 3 failures, made at most 10 swaps a run, and waited an hour between limit or stop orders. Add
  a cap with `auto set`, and take one off with `none`. After a run that was started and failed, a rule waits 1 minute, then longer
  each time up to 1 hour; `--retry-wait` changes that. A rule made with an older version keeps the caps it was saved with, and
  `auto show` gives the command that removes them.
- **Perps are on from the start**, with no limits required and none with a maximum set by the kit. You still connect a Hyperliquid
  account once, with `perps setup`. Add limits when you want to. If you had turned perps off, they stay off.
- **Purchases and the MCP action tools are on from the start** and ask for approval until you automate them. An agent from an older
  version that never chose now lists its spending tools to the AI app it is connected to; `mcp actions off` hides them.
- **An upgraded agent is told once which limits it still has**, each with the command that removes it. Limits set with an older version
  stay as they are until you change them.
- **Refusals say how to go on.** A spend stopped by a limit says the owner set it, the number, and the commands that change and remove
  it. For the daily limits it also says when room frees up. When Sato Hub has paused new trades, the message says that, and that
  sends, x402 payments and closing a perp position still work.
- **An update notice starts with what to do**: the update command, then to send the swap again if it did not go through.
- **`overview` asks Hyperliquid only once perps are set up.** Until then this wallet's address is not sent there.
- `status`, `doctor`, `overview` and `report` with `--json` no longer have `paused_until`, `pause_cause`, `pause_ended`, `pending`,
  `pending_raises` or `pending_limits`, and the MCP status tool no longer has `starts_at`. The `limits_not_set` and `chains_not_set`
  refusals are gone. The `raise_effective` alert is sent when a raise is made, and `raise_scheduled` is no longer sent.
- New with `--json`: a trade that waits for the owner lists what was flagged in `needs_approval.warnings`, and the limits carry
  `trade_warnings` and `mcp_actions`.

- **When a swap or bridge stops, Sato Hub is told right away.** The kit sends the exit code, the ids of what stopped it, and the chain, so
  a fault can be found the same day. Never a token, an amount, an address or an error message. Before, the kit kept a note and sent it
  with the next quote, so a stop with no next quote was never reported. After a swap goes through, that note also names what an older
  version would have refused it for, such as `fee_missing` or `token_to_token` (README, "What is reported").
- **Every request to Sato Hub names the form of answer this version reads** (`x-sato-kit-contract: 1`), so Sato Hub can keep sending it
  answers it understands after newer versions are out.

### Fixed

- **A Solana swap Sato Hub gave no quote for now says why**, for example a rate limit and when to try again.
- **A Solana swap tries again by itself.** When its simulation fails, it gets a new quote, checks it again, and tries up to two more
  times. When Jupiter asks it to slow down, it waits, up to about 30 seconds for the whole swap.
- **No route, or an answer with nothing to sign, is one plain stop.** Before, it could show as several unrelated errors.
- **If Jupiter retires the address this version uses for Solana swaps, the kit says so** and gives the update command.
- **A token is no longer called unsellable because its price moved during the check.** On the EVM chains, the test that sells a purchase
  straight back now leaves a little room and tries again. If the price keeps moving, the kit says it could not check.
- **Every stop has an id**, so `doctor` and Sato Hub can say what it was.
- **A gap in Sato Hub's published key list no longer stops trades.** When the list is empty, cannot be reached or does not carry the key
  this version was released with, the kit checks the signature with its own copy of that key.
- **A swap or bridge answer signed with a key Sato Hub has revoked is refused**, also with warnings on automatic. Someone else may hold that
  key, so the answer may not be from Sato Hub.
- **`repair` keeps the limits you set.** After an earlier repair or an upgrade, it could miss them if the limits file was gone too. It
  now finds them, and says so when there are none to put back.
- `policy show` and `status` say spending is frozen when the limits file is missing.
- **The check that a token can be sold back asks once more when the first price cannot be built**, this time without private market
  makers.
- **Perps setup reads the owner's choices again right before each signature.** Turning perps off, or `stop`, while setup is running now
  stops it there.

### Good to know

- A limit is a setting, not a lock: `policy set` asks for no code, so whoever can run commands on the agent's computer can change it.
  For a hosted bot, such as one on Grok, that includes the AI itself. Fund it like a spending account.
- Unchanged: `stop` and `resume`, the freeze when the kit's files are changed outside it, and the approval codes. The kit
  still refuses a transaction that would take more from the wallet than the trade says, or that would fail.

## v0.7.4 (2026-12-29)

### Fixed

- **A sale of a chain's own coin (ETH, BNB, POL) could run out of gas and fail.** With no approval sent just before it, the swap was
  signed with the node's bare gas estimate instead of the kit's own limit, which has room to spare. A route that needed a little more
  by the time it landed was cancelled by the chain: nothing was sold, and the network fee was spent. Seen in a real sale on Optimism.
  Swaps and bridge orders now always carry at least the kit's own limit, also when an approval was already open. Arbitrum's swaps
  already did. The network fee a swap's preview shows was worked out from that limit all along.
- **Larger swaps could be refused, and some tokens called unsellable, for want of gas.** The kit simulated every swap with at most
  2,000,000 gas (5,000,000 on Polygon). Routes that split a trade over many pools need more, so on Base, Arbitrum and Optimism some
  good swaps were stopped as "would fail", and some tokens as "cannot be sold back". A swap that runs out of gas in the simulation is now
  simulated once more with up to 8,000,000, and signed with half again what it used within that cap, always more than the limit that ran
  out. A wallet that cannot pay for that whole margin signs a lower limit, never under what the kit works out from the simulation that
  the swap needs, and one that cannot pay for the swap itself is stopped before it pays for an approval. An owner's own network fee cap still applies.
- **A Solana swap could stop because a venue paid less than it quoted.** Some venues quote a better price than they deliver, so
  Jupiter picked them, the kit's simulation came out under the slippage limit, and the one fresh try could pick them again. The kit
  now tries up to twice more, each time around the venues that fell short, with the same amount, slippage limit, fee and checks. If
  there is no other route, or only one more than 2% worse, it asks as before.
- **A good Base swap could stop with "this kit's own simulation could not run".** Some public Base nodes often refuse a simulation
  that names a block number, because they have already moved past it. The kit asked the same way three times. After such a refusal the
  last try now leaves the number and time to the node, as on the other chains. Bridges, sends and purchases on Base use the same simulation.
- **A finished swap or bridge could wait two minutes and then say its approval was still open when it was not.** Right after the trade, a
  public node that had not caught up could still show the old approval, so the kit sent a transaction to take it back for nothing. It now
  reads the approval as of the trade's own block, and asks again when a node does not have that block yet. If it did have to take an
  approval back and could not see that transaction land, it reads the approval again before it says that it is open.
- **A token approval that never got into a block could stop every trade after it.** A public node can accept a transaction and never pass
  it on. The next one gets the same number in the wallet's queue, and the node refuses it unless it pays more. When the one waiting is
  the kit's own approval, or its approval of 0, the next transaction now offers a quarter more, and never over five times what the
  network asks at that moment. An owner's network fee cap applies to it as to any other transaction.
  Only one of the two can ever land. A payment, swap or bridge that is waiting is never replaced this way.
- **A transaction that one node keeps to itself now reaches the others.** When a transaction was accepted but is in no block after 20 seconds,
  the kit hands the same signed transaction to every node on the chain's list, once. It is the same transaction, so it can only land once.
- **A refused transaction now says why.** The kit printed "Missing or invalid parameters" for most refusals; it now gives the node's own words.
- **Some Solana tokens could be sold but not bought.** Tokens whose only pool is one Jupiter does not build with its shared accounts,
  many newer pump.fun tokens among them, stopped on a buy with `solana_swap.no_buildable_route`. The kit now tries such a buy once more
  through the wallet's own accounts, as it already did for a sale, with the same slippage limit and the same Sato Hub fee to the same
  account. It asks Jupiter for its `route_v2` instruction there, because the older one cannot take the fee on these tokens. The kit reads that
  instruction in full before it signs, refuses it anywhere else, and stops when the simulation does not show the whole fee arriving.
- **A wallet's first buy of a pump.fun coin now goes through.** On a wallet's first trade there, pump.fun opens an account for it, at the
  wallet's cost (about 0.0007 SOL). The kit refused a buy that paid for one (`solana_swap.sim_input_outflow`). It now allows that cost on a
  Solana token bought with SOL or USDC, as it already did when a token is sold for USDC: only as much SOL as the simulation shows in newly
  created accounts, and at most 0.00203928 SOL. Such a cost, the network fee and any new account of your own come to at most
  0.00418356 SOL together. The dry run, the preview and the result show it as a one-time cost, and an approval request says the most it can be. A
  later check that finds a higher cost than the one shown stops the buy before anything is signed (`price_changed`). The buy also stops
  when the cost is worth more than what you spend, or, when you pay in USDC, when Jupiter's quote holds no SOL price to compare it with.
  The minimum you receive and the Sato Hub fee are checked as before. Like network fees, this cost is not counted in the USD limits.
- **A buy that would open an account for an unrelated token is refused**, whoever pays for that account.
- **Selling or bridging more than the wallet holds now says so.** The kit reads the balance once, before it asks for a quote, and
  refuses with `insufficient_balance`, naming the amount, the balance, the asset and the chain: "this swap sells 55 POL, but the wallet
  holds 44.91 POL on Polygon; nothing was signed. If it only just arrived, try again in a few seconds". Before, this showed up as a failed simulation. It covers swaps on every EVM chain and
  Solana, and bridges from every source chain, dry runs included. If the balance cannot be read, the trade carries on and the later
  checks decide as before.
- **Jupiter's list of venues is current again (2026-12-28),** so the kit can read routes through the newest ones.

## v0.7.3 (2026-12-27)

- **Swaps and bridges on Ethereum and Optimism**, with the same checks, fees and receipts as on the other EVM chains. Built and
  unit-tested; none has been run live on either chain. Swaps need Sato Hub's swap service to accept the two chains. An agent uses
  a chain only if its limits name it (`policy set --chains`). Optimism's USDT (USDT0) is now a pinned stablecoin there.
- **Selling Ethereum's USDT.** When an older approval is still open, the kit sets it to 0 and then approves the amount (two
  transactions, both shown).
- **A bridge sends USDC or ETH.** USDT is now refused before anything is asked, on every chain, with the way round it (swap it to
  USDC, then bridge): deBridge sends USDT orders through a contract the kit does not read, so the kit already refused them after
  the quote.
- **Perps on Hyperliquid: one setup command.** `perps setup` saves the owner's limits and runs the three owner steps of
  `perps enable`. There are no default limits, and both earlier commands work as before.
- The kit-update notice gives the npm install command, with GitHub as the alternative.
- The Python agent template says the package is on PyPI as `sato-agent`.

Solana token swaps: some that could not be built now can, and the ones that stop say why. None of your limits changed, and no fee,
slippage or approval rule. One built-in check on SOL now allows a one-time account cost, in one kind of sale (below). Every
transaction is still decoded, checked and simulated in full before it is signed.

### Fixed

- **Some tokens could be bought but not sold.** Jupiter cannot build every route with its shared accounts, and when it had no
  other route the sale stopped. The kit now tries such a sale once more the plain way, through the wallet's own accounts, with
  the same slippage limit and the same Sato Hub fee. It does this only for a sale, only after the usual way has run out, and only
  for a route that passes through nothing but the token, USDC and SOL. When Jupiter's best route also passes through another
  token, the kit asks again for one that does not, at most twice in one swap, and says so. Some sales still stop, for example
  when a very small holding costs more to sell than it returns.
- **A wallet's first sale of a token for SOL could be stopped by the kit's own fee check.** Some pools open an account for a
  wallet's first trade, paid out of the sale. The kit left that SOL out when it worked out the largest fee it would accept, so
  the normal Sato Hub fee looked too high (`solana_swap.fee_account`). It now counts it, up to the cost of one token account.
  The fee itself and the minimum you receive are the same. When that one-time cost puts a small sale below its minimum, the sale
  still stops, and the message says so.
- **A first sale of such a token for USDC stopped as well** (`solana_swap.sim_input_outflow`), because there the account is paid for
  with the wallet's own SOL. The kit now allows that cost when a token is sold for USDC: only as much SOL as the simulation shows
  in newly created accounts, and at most the cost of one token account (0.00203928 SOL). Network fee, a USDC account of your own
  and this cost together stay under the cap the kit already had (0.00418356 SOL). The dry run and the result show it as a
  one-time cost, in SOL. A sale stops when that cost is worth more than the USDC it returns, at the SOL price in Jupiter's own
  quote, or when the quote holds no such price. Nothing else checks that price: the limits in SOL above do not depend on it.
- **Within one run, and from an MCP preview to its execute, what is signed never costs more, once, than what was shown.** Every
  later check of the same sale (the execute after a preview, the last check before signing, a rebuilt transaction) is held to the
  one-time cost of the first. If it is higher by then, nothing is signed and the sale stops as `price_changed`; use `--dry-run` or
  a new preview to see the new cost before anything is signed. On the command line a `--dry-run` does not bind the next command:
  that one is a new run, with its own quote and its own one-time cost, under the same caps. In ask mode, where you approve before
  the quote, the request now says the most such a sale may cost (`needs_approval.one_time_cost` with `--json`).
- **A price that moved between the quote and the simulation** no longer stops a swap at once. The kit asks for one fresh quote,
  with the same slippage limit and fee, and checks everything again. It does this once, before anything is signed. If that
  stops too, the message says it was tried twice.
- **A swap between SOL and a token is now checked for the wallet's USDC too.** The kit's own simulation refused a swap that took
  any other token, but on these pairs it did not look at USDC. It now refuses on every pair a swap that would take USDC, close or
  give away one of the wallet's other token accounts, or leave behind a new account for a token that is not part of the swap.
  Earlier versions, v0.7.2 included, have this gap.
- **"No quote" is said as no quote.** When Sato Hub gets no quote from Jupiter for a Solana swap, the kit says so and gives Sato
  Hub's reason (`sato_no_quote`). It may be a temporary problem, so it is worth one more try later. It used to say the answer was
  about a different swap (`response_mismatch`).
- **No stop without a reason.** When the Solana server limits how often it answers, the kit waits and asks again, at most twice;
  when the server cannot be reached or reports a fault, once. This now covers the reads before a swap, the lookup tables and the
  simulation, and adds at most 15 seconds to one swap. If there is still no answer, the stop has a rule id and names the setting
  for another server (`SATO_AGENT_SOLANA_RPC`): `solana_swap.rpc_rate_limited`, or `solana_swap.rpc_unavailable` when the server
  cannot be reached, reports a fault or gives no answer in time. Other failures while a transaction is verified still stop as
  `solana_swap.decode` or `solana_swap.sim_unavailable`. A quote Sato Hub did not return, a link it could not resolve and an expired Solana quote have
  rule ids too.
- **Less waiting, and a line that says why.** The kit prints one line before it builds a sale the plain way and one before it asks
  for a fresh quote (not with `--json`). A second build of the same swap starts from what Jupiter could not build the first time.
- **`--json` says when to try again.** After a stop because Sato Hub had no quote or the Solana server gave no usable answer, the next
  step is `run_again_later`. A real swap that ended in an error still says to look at what was recorded first.
- **Clearer words** when Jupiter cannot build a token's routes (repeating the same swap will not help), when a token sits in an
  account Jupiter does not use, and when a sale takes more SOL in fees and rent than it returns.

## v0.7.2 (2026-12-27)

Packaging only. The kit is on npm as `sato-agent`; a registry manifest (`server.json`) is added. No command, limit or
behaviour changed since v0.7.0.

Also fixed: the header of `skills/sato-agent/SKILL.md` now parses as YAML, so skill installers can read it, and the
Python package's description and homepage are corrected.

## v0.7.1 (2026-12-26)

Documentation only. The README now opens with what the kit is for any agent and the ways to run it, and the Grok Bot setup
sits under "On a Grok Bot". No command, limit or behaviour changed since v0.7.0.

## v0.7.0 (2026-12-23)

For an agent that works on v0.6.7: its wallet, limits, chains and history are kept, and the new parts that sign or spend stay
off until the owner turns them on or runs them. Some commands do behave differently: see "Changed" and "Fixed". The README
section "Upgrading to v0.7.0" is the short version.

### New

- **Stop and resume.** `stop` ends every new spend from this folder at once, with no approval and no network, also what was already
  previewed or approved. `resume` ends the stop with the owner's approval. Lookups, `reconcile`, `backup`, `policy set`,
  `policy cancel` and closing perps positions still work. Older versions of the kit ignore a stop, and something already sent
  cannot be taken back.
- **`reconcile`.** Looks up what became of spends that never got an answer, and records what the chain (or Hyperliquid) proves. It
  only reads. `status` shows how many spends are unfinished, and `bridge status` shows each leg of a bridge.
- **`pay --collect` and `pay --give-up`.** Ask again for an x402 answer that was lost or failed, without paying twice, or stop
  waiting for it. Payment and delivery are shown as two facts.
- **Practice mode.** `practice start` makes a separate folder with a throwaway wallet, play money and a simulated network
  (`docs/practice.md`). Payments and chain calls are simulated, including paying an x402 seller on your own computer on
  Base or on Solana; read-only Sato Hub lookups still go out.
- **More views.** `overview`, `report` (`docs/report.md`), `chains` (what is on for each chain and why), `fund` (where to send
  money, with a link and a QR code, `docs/fund.md`) and `price` (an estimate of a swap on Base before there is a wallet).
- **Ethereum and Optimism**, for balances and for sending the coin and the listed stablecoins only. The owner adds them with
  `policy set --chains` (`docs/chains.md`).
- **`research` and Sato Hub data commands** (`search`, `resource`, `skills`, `preflight`, `install-steps`, `plan`, `agents`,
  `changes`, `find-service`). They need no wallet and sign nothing. An unknown value stays unknown, never 0.
  An answer without what it has to hold, and a page of `changes` that is not whole, end with exit 1, never as an empty result.
  `find-service` prints no `pay` command for an address with a part still to be filled in, and carries `--max-price` into the command.
- **A local MCP server, `sato-agent mcp`** (`docs/mcp.md`). Its tools look things up. `mcp actions on` (the owner's approval, then
  24 hours) adds tools that act: each is one command of the kit, with the same limits and checks, and outside the limits it is
  refused with the rule. Asked for a chain that cannot do that action, a tool says why. New dependency:
  `@modelcontextprotocol/sdk` 1.32.3, pinned.
  A preview (dry run) is kept in the agent's folder and binds its terms for 30 minutes: after a restart or from a second server,
  an execute with a changed payee, a higher price, a minimum lower than the one shown or another wallet is refused before anything is signed. A better
  deal passes. A call that carries the whole instruction and your own job id still runs in one step.
- **Who can change the limits** (`docs/restricted-setup.md`). What an agent with a shell on the wallet's machine can do to its own
  limits, what a 24-hour wait and alerts show you, and the setup where it cannot: the agent reaches the kit through `sato-agent mcp` only.
- **`reconcile` over MCP.** The server lists `reconcile` whether or not the action tools are on. It signs and sends nothing.
  `pay --collect` is on the command line only.
- **Automation, `auto`** (`docs/automation.md`). A rule the owner approves once runs kit commands on a schedule or a condition,
  inside the wallet's limits and its own caps. `swap` also takes `--min-out`.
  A rule that runs once turns itself off after a run that spent, or was cut off; `auto resume` lets it run once more.
  With a dollar cap, a payment carries the cap as `--max-price` and `--amount all` runs for the amount the dry run showed.
- **Charge for your agent's service, `sell`** (`docs/sell.md`): one command, local server or file behind a price in USDC, over
  x402. You choose the facilitator; there is no default. No sales or income are promised.
- **Extensions and starter projects**, `add`, `ext` and `create` (`docs/extend.md`). Another MCP server's tools over HTTPS, after
  the owner approves the address and then each tool.
- **Local-program extensions are an owner-enabled preview without isolation.** `ext add --command` is off unless the owner sets
  `SATO_AGENT_EXT_LOCAL=1`: the program runs with your own access to files and network, and the kit does not isolate it. One added
  with an earlier candidate stays listed and is not started without the variable.
- **Modules.** `policy set --modules research,trading,payments,identity,automation` limits which parts of the kit an agent has.
  Nothing changes for an owner who chooses nothing. Removing a module takes effect at once; adding one waits 24 hours.
- **Network fees shown, and an optional cap.** A send's and an EVM swap's dry run show the most the network fee can come to, and
  `policy set --max-gas-usd-per-tx` caps it for every EVM transaction. On Base and Optimism the figure includes the fee for posting
  data to Ethereum (the L1 data fee), as quoted by the chain at that moment; if it cannot be read, a set cap refuses
  (`docs/chains.md`).
- **Job ids.** Every spending command has one, and `--job-id` lets you give your own: the same id with the same request does not
  act again, however `--practice` or a figure was spelled, from the command line, MCP or Python. A job is recorded once something
  is reserved to be signed. `job` and `jobs` show them. A further spending authority (`docs/authority.md`) is in the code and **off by default**.
- **Python and container files** (`python/`, `deploy/`).
- **More ways to keep a key or sign** (`wallet`, `sign`, `keys migrate`), alerts (`notify`) and an exchange account
  (`exchange`). These are under "Preview" below.

### Changed

- The x402 libraries (`@x402/core`, `evm`, `fetch`, `svm`) move from 2.28.0 to 2.29.0, and `zod` under them from 3.25.76 to
  4.6.7. An install no longer prints the three "ERESOLVE overriding peer dependency" warnings. The library now rejects a 402
  answer over 1 MiB, and on Solana a server whose offer does not accept a version 0 transaction is refused before signing.
- Every signature the kit's wallet keys make now declares a **purpose**. A request with no purpose, or one that does not fit what
  it declares, is refused and nothing is signed (`docs/signers.md`).
- `backup --reveal` prints the keys only at a terminal, and never under `sato-agent mcp`. For the owner of an agent that has no
  terminal, `backup --to <file>` writes the backup to a new file (mode 600, not inside a git repository) without printing a key,
  and `restore --from <file>` reads it. `backup --reveal --json` is refused. BOT.md no longer has the agent show keys in chat.
- `perps open` and `perps close` with `--dry-run` now show the order and send nothing (see "Fixed").
- `pay --dry-run` on a request that is not `GET` or `HEAD` sends nothing, not even to the server.
- A second `pay` for the same link, method and data is refused (`duplicate_request`) while an earlier payment for it is open, or
  settled and not delivered.
- A spend with no proven outcome stays in the 24-hour total (and in the swap count), however old it is, until `reconcile` proves
  what became of it or the owner releases it; in 0.6.x it left the total after 24 hours. `status`, `holds`, `overview` and an
  automation rule's daily cap count it the same way. `holds` lists these spends with what resolves each, and `holds clear` now
  stops one counting in the ledger too, except a signed x402 payment that can still be used (refused until it cannot be).
  `reconcile` goes on looking up what was released, and counts it again if it went through. Unfinished rows left by earlier
  versions count again after the upgrade: run `reconcile`.
- A payment that was signed and sent stays in the 24-hour total until there is proof that it moved no money, or the owner
  releases it. (Proof that it went through lets it leave the total 24 hours after it was made.) Some cases that ended
  with exit 1 now end with exit 4 (outcome unknown, do not retry). More is checked before signing, so most refusals hold nothing.
- A command with no dry run refuses `--dry-run`, and commands that act refuse extra words (exit 2, nothing done). This can stop a
  script that passed one by mistake. `perps close-all --market` is refused.
- With `--json`, errors also print one JSON document, with `sato_agent` (`result`, `exit_code`, `error`, `next`): read
  `sato_agent.ok` rather than treating any output as success. `needs_approval.code` is `null` there; run the command without
  `--json` to get the code. In `perps open --json`, `receipt` is now `sato_hub_report`.
- `register --resume` asks whether to link the saved Sato Passport when the ledger does not show whose it is
  (`passport_undecided`), and `--again` now counts with `--resume`. A second `register` transaction that is not confirmed ends
  with exit 4.
- `recommend` ends with exit 1 when Sato Hub's tool says it failed.
- On Polygon, the address `0x0000000000000000000000000000000000001010` now means the chain's own coin, POL, in `send`, `swap` and
  `token`: priced, counted against the USD limits and sent as a native transfer. It was read as a token with no price.
- `referral create` and `referral set-payout` sign only with the kit's own wallet, and only when this folder's seal names it.
- The Bitrefill sign-in signs with the wallet in use on the EVM side (`wallet use`: the kit's own unless the owner switched), and a
  gift card is paid only by the address that signed in.
- A folder from before v0.6.0 that has a wallet and no limits needs the owner's `repair` once before commands of a module run.
- `wallet.json` with looser permissions is set back to mode 600 when it is read.
- The Hyperliquid trading key is now kept where the wallet's keys are. In a `wallet.json` wallet nothing moves (it stays in
  `perps.json`). In a keychain wallet a new trading key goes into the keychain, and one that `perps.json` already holds keeps
  working from there until `keys migrate` moves it (also `--to keychain` on a wallet that is already there). `keys migrate --to
  file` moves it back. `doctor`, `status`, `overview` and `perps status` say where it is (`key_store`). A backup does not hold
  the trading key, as before. `perps revoke` also removes the entry after the folder was moved, and says when it cannot
  confirm that a keychain entry is gone. On Linux, a `secret-tool` lookup that prints an error now counts as a keyring that
  cannot be read, not as a missing entry.
- Node 20.18 or newer. A normal install prints one engine warning for a tool inside a dependency that the kit never loads;
  `npm install --engine-strict` needs Node 22.12 or newer. This changelog is now part of the package.

### Fixed

- **In v0.6.5, v0.6.6 and v0.6.7 the perps commands ignored `--dry-run`.** `perps open --dry-run` signed and sent a real order,
  `perps close` and `close-all` with the flag really closed positions, `perps revoke --dry-run` really revoked, and
  `perps enable --dry-run` ran its steps (each still behind the owner's code). `perps open` and `close` now preview;
  `close-all`, `enable` and `revoke` refuse the flag. To check an agent that used it: `perps positions`, `perps orders` and
  Hyperliquid's own trade history for the wallet.
- Earlier versions also ignored the flag on `register`, `join`, `passport keep`, `cancel-claim`, `issue-claim` and `prove`,
  `referral create`, `set-payout`, `offer` and `decline`, `policy set` and `cancel`, `settings set`, `init`, `restore`, `repair`,
  `unpause` and `backup --reveal`. These now refuse it. A mistyped one (`dry run`, a long dash) stops the command too.
- `sato-agent --version`, `-v` and `version` print the version. Before, `--version` was a usage error.
- `sato-agent mcp` no longer drops requests that are still being answered when its input closes (only `initialize` was answered
  when several were piped in at once). It waits for them for at most 10 seconds.
- **The access key in your own RPC address is no longer printed or saved.** v0.6.7 could repeat the whole address in an error and,
  for a failed Solana payment, save it in the ledger. If that happened, replace the key at your provider.
- `pay` no longer writes the request's data and headers into the ledger when the Sato Hub check was skipped or could not run.
  Lines already there stay: if one held a password or key, replace it.
- A damaged file in the agent's folder is named, never quoted, and a key that cannot be read is not repeated in the error.
- A failure after something was sent now says that it may have gone through, names the command that shows it and says not to run it again first. `join`, `referral create` and `referral set-payout` have no command that shows it; their own message says what to do.
- A Solana Pay transaction request is simulated again just before signing (`checkout_changed` if it now costs more or pays
  someone else). An answer that breaks off halfway counts as a failed delivery.
- A swap or bridge that another transaction overtook resets its approval at the right nonce; after a failure the message says
  what became of the approval.
- After a perps order, the kit says only that its report to Sato Hub was sent, failed or was not attempted, and after a swap
  with a referrer it says which of five things happened. Hyperliquid's own time decides that an order was never placed.
- With `SATO_AGENT_AUTHORITY=on` (off by default), the spending authority's 24-hour totals now count the ledger's spends that
  its own record does not have: sends made with the switch off or in shadow mode, and payments, swaps, bridges and purchases.
  Each counts once; a released one does not; one with no known outcome is held (`docs/authority.md`).

### Preview (tested only against stand-ins)

These have tests against fakes written by this project. None has been run against the real service or tool it stands for, so
expect differences.

- The operating system keychain as the key store (`keys migrate --to keychain`, or `SATO_AGENT_KEYSTORE=keychain`; macOS
  `security`, Linux `secret-tool`). A new wallet stays in `wallet.json` unless you choose this.
- Provider wallets: Coinbase Developer Platform, Privy, Turnkey, WalletConnect and your own external command
  (`docs/wallets.md`). The kit's own wallet is the default.
  With another EVM wallet chosen, a gift card is signed in to and paid by that one wallet; if the choice changes in between,
  nothing is paid.
  Coinbase's own send covers Base, Arbitrum, Polygon, Ethereum and Optimism, not BNB Chain. The kit's commands ask a provider
  wallet to sign, and broadcast themselves.
- A `pay` automation rule's approval card gives the size and digest of the body and link query it does not show, and
  `auto show <id>` prints them in full (not over MCP).
- An outside wallet that does not answer a request to sign a transaction in time, or a signer command that fails or answers
  unreadably, now counts as unknown (held, not retried), not as refused.
- The Coinbase Advanced Trade connector, `exchange` (`docs/exchange.md`). No request has been sent to Coinbase from this code.
  Its limits apply only to the portfolio you approved them for.
- The x402 facilitators `sell` talks to.
- Alert channels: webhook, Telegram and your own command (`docs/alerts.md`).
- The container files in `deploy/`: the tests read them as text and build no image.

## v0.6.7 (2026-12-21)

**A plain update line when Sato Hub's signed swap answer says a newer kit is needed.** Sato Hub can add an additive `kit_update` field (`min_version`, `reason`, and more it may add) to its signed swap answer. Only after the answer's signature is verified (Base, BNB Chain, Arbitrum, Polygon and Solana swaps), and only when this kit's own version is below `min_version`, the kit prints one line: the version you run, the version the route needs, Sato Hub's reason (cleaned and cut short), and the install line for that version. A link is shown only when it is an https link on satohub.ai or github.com/satohubai. If a later check stops the swap the line is still shown (stderr; `--json` adds `kit_update` next to `refused`). It is information only: no check before signing, limit, approval, fee rule or pause depends on it, and the kit never updates itself. An unsigned or unverified answer never prints it; a malformed `kit_update` and any unknown field are ignored.

**`sato-agent doctor`.** A health check: kit version, the spending pause (or a freeze), the chains the owner chose ("not set" for a policy without them; a chain this kit does not know is shown as written), the last swap note from `last-outcome.json` (exit code and rule ids, with a plain reason for the common ones), and whether perps is on. No network call (it does not check for a newer kit: the kit has no update check of its own). It reads the wallet file only for its two addresses, as `status` does; never prints a key; holds the ledger lock briefly; changes no record (an older folder is not sealed, no pause starts, the last swap note is not deleted).

**`perps status` ends with a four-step checklist until perps are ready to trade.** The steps: perps on and markets picked, Sato Hub's builder fee approved on Hyperliquid, the Hyperliquid account funded, ready to open. Each step shows its live state (ready, not ready, or unknown with the reason, when Hyperliquid or this computer could not be read) and the exact next command; the commands carry placeholders, the kit never picks a market or a limit, and a wallet Hyperliquid's `legalCheck` does not allow gets no command at all (Hyperliquid decides). "Funded" reads the perps account value; when that is $0 it reads the spot balances too, and funds sitting in spot show as unknown (a unified or portfolio-margin account keeps its collateral there, a standard one needs it moved to perps; the kit does not tell which), never as "fund this". `--json` adds `checklist` and `funding`; every earlier field is unchanged. It signs nothing and changes no plan, fee or trade rule.

**Wrapped BTC is a known major asset, like ETH and SOL: cbBTC on Base, Arbitrum and Solana, BTCB on BNB Chain.** Each is pinned in `src/chains.js` (`wrappedBtc`) by its address or mint, read from the chain and from the issuer's own page on 2026-12-20, and priced from Chainlink's BTC/USD feed on its chain (Solana's cbBTC through Base's feed, as SOL is). A token at a pinned address whose chain-read decimals (on Solana, also its token program) differ from the pin is refused, never priced as BTC. Name it `BTC`, its own symbol (`cbBTC`, `BTCB`, any letter case) or its address; another wrapped BTC's name (`WBTC` on Base, say) is refused with a plain message instead of being mapped onto the pin.

- **Behaviour change for existing users: sends of wrapped BTC now count against your dollar limits.** A send of cbBTC or BTCB is valued at the BTC/USD price and held to `max_usd_per_tx` and `max_usd_per_day` like ETH; before, it counted $0 and was recorded `unpriced`. With no fresh BTC price the kit does not send it (`price_unavailable`).
- **Behaviour change for existing users: swaps of wrapped BTC are now charged the major rate.** cbBTC or BTCB with a stablecoin is the major tier (0.15%, held to the major ceiling); it was the token tier (0.75%). A swap is sized from the BTC price and its quote held to the feed (3%). The fee is never taken in the wrapped BTC: it is taken in the stablecoin (the output when you sell the wrapped BTC). A wrapped BTC against a long-tail token is refused (`wrapped_btc_with_token`) before Sato Hub is asked, because the fee could only be taken in the BTC or the token; swap through a stablecoin, the chain's coin or SOL instead. Between majors one side must still be a stablecoin (cbBTC ↔ ETH is not supported). Solana's fee accounts are unchanged (USDC and wrapped SOL only).
- **WBTC is unchanged** (owner ruling, 2026-12-20): it is not pinned on any chain, stays an ordinary token, unpriced ($0 against the limits), and its swaps stay the token tier (0.75%), which is what Sato Hub discloses for it.
- **Release order:** this kit refuses a cbBTC or BTCB swap that Sato Hub discloses at the token tier (`fee_tier_mismatch`: dearer than the kit's reading) or with its fee in the wrapped BTC (`fee_side_not_major` / `fee_side_mismatch`). Sato Hub's matching fee change must be live before this kit is used.

## v0.6.6 (2026-12-19)

**A Grok Bot running the kit may use perps on Hyperliquid at its owner's request.** BOT.md has a "Perps on Hyperliquid" section and the Grok skill (`skills/sato-agent/SKILL.md`) a short one: the bot acts only when the owner asks, tells the owner the risk and Sato Hub's builder fee word for word, uses the owner's perps limits (no defaults), shows the owner each of the three `perps enable` steps and approves one only after the owner's yes, relays Hyperliquid's `legalCheck` answer plainly when it says no or cannot be run, and leaves funding Hyperliquid to the owner, by hand. Hyperliquid's own `legalCheck` decides who may trade; the kit adds no Grok check of its own. No code path changed: `legalCheck`, the limits, the approvals, the builder pin and the signer allow-list are as in v0.6.5. Nothing changes for an agent that does not turn perps on.

## v0.6.5 (2026-12-19)

**Perps on Hyperliquid, opt-in for a self-run kit, now run on mainnet** (testnet with `SATO_AGENT_HL_TESTNET=1`): `perps enable | status | revoke | open | close | close-all | orders | positions`, off until the owner sets every perps limit and turns perps on (see README, "Perps on Hyperliquid"). The builder fee approval, the trading key and the notional counted against the perps limits are per network, and `perps enable` asks again on mainnet, the jurisdiction confirmation included: a yes given on testnet does not count there. Not part of the Grok Bot setup in this release (v0.6.6 changed that); nothing changes for an agent that does not turn perps on.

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
