# The spending authority

Code: `src/authority/`. Today's ledger (`src/ledger.js`) and limits (`src/policy.js`) decide every spend. In both, a spend with no
proven outcome counts against the limits until it is resolved, however old it is.
`SATO_AGENT_AUTHORITY=on` makes `send`, and only `send`, pass the authority as well. `SATO_AGENT_AUTHORITY=shadow` records what it
would have answered and changes nothing.

## Job ids

Every spending command (`send`, `pay`, `swap`, `bridge`, `buy`, `checkout`, `giftcard buy`, `order`, `perps open|close|close-all`)
has a job id, with the switch on or off. `--job-id <id>` gives your own (1 to 100 letters, digits, `. _ : -`); without it one is
made. It is in `--json` as `job_id`, or printed as `Job: <id>` once something is on record under it (or when you named it): a
command that reserved nothing has no job to look up. The line is on stdout when the command exits 0, and on stderr otherwise and
for `pay`, `buy` and `giftcard buy`, whose output ends in a paid answer or a code.

- The id and a digest of the command line are written on the ledger row. `--json`, `--approve`, `--dry-run`, `--wait` and the id
  itself are not part of the digest; everything else is. `--skip-check` is part of it: it changes what protects the spend.
- The same id with the same request does not act again: the answer has `existing: true` and the job. Exit 0 when settled, 1 when it
  moved nothing, 4 while its outcome is not known.
- The same id with another request is refused: `job_conflict`, exit 3.
- A command that reserved nothing (a refusal, a dry run, a wait for approval) leaves no job, so the id is free.
- Another run with the same id at the same moment is stopped at the reservation (`job_exists`).
- A job that failed is not tried again under its id.

`jobs` and `job <id>` also list the orders in the exchange's own record, marked `kind: "exchange"`; they are not ledger rows, take
nothing from these limits and are never holds. `job <id>`, `jobs [--open] [--limit n]` and `holds` read them and write nothing: they show the authority's record as it stands
against the ledger. The same three are read-only tools of `sato-agent mcp` (`job`, `jobs`, `holds`); `holds clear` is not offered
there. A paid link is shown without its query. `--collect` and `--give-up` take no job id.

## In charge of `send`

With `SATO_AGENT_AUTHORITY=on`, inside the ledger's own lock:

1. The ledger judges as before. The authority's grant is rebuilt from `policy.json` when the two differ.
2. **The stricter answer wins.** If the ledger refuses, the send is refused. If the authority refuses (or its record is damaged),
   the send is refused. A disagreement is written to the shadow log.
3. The job is reserved; `dispatch()` happens on the ledger's `signed` line, before the transaction is broadcast; `confirmed`
   settles it and `failed` releases it. The ledger's lines are written as before, so `status`, `history`, `reconcile` and
   `overview` read as before.
4. A command that ends, or is killed, without a final line leaves the job held (or, never sent, released). The next `send` or
   `holds clear` writes what the ledger shows into the record; until then `job`, `jobs` and `holds` show it without writing.

The first run imports the history. It says once, on stderr, how many earlier spends have no recorded outcome and are now held.

**Spends it did not record still count.** A spend made with the switch off or in shadow mode, or a payment, swap, bridge or
purchase (which the ledger alone decides), is in the ledger and not in the authority's record. Before the authority judges a send,
it writes into its record every ledger spend of the last 24 hours, and every unfinished one of any age, that it does not have
(`adopted`): once each, matched by the
ledger row and the job id (a job with the same id covers a row only if it takes at least the row's dollars and token units).
A released one is not written. One with no final ledger line is held: it counts until the ledger shows
an outcome or the owner clears it, also after 24 hours. Nothing is written from a ledger that refuses the send (changed, cut short
or unreadable), and `holds clear` adopts nothing from such a ledger either.

**No new approval.** An action the policy allows is not asked about. For a token with no price:

- the owner's yes for that send (with the switch on, `send --asset` asks for it when no cap covers the token, also with
  `--trade-warnings auto`) is recorded on the job as a one-time exception for exactly that chain, asset, recipient and number of
  units (`grant_exception`); or
- a standing cap, `policy set --unit-cap <chain>:<token>:<per_tx_units|none>:<per_24h_units>` (smallest units), needs no approval
  while its 24 hours have room. Adding or widening one applies at once and is logged as a raise.

Without either it is refused. The standing cap only matters with the switch on.

`holds` lists every spend counted because its outcome is not known, held by the ledger, the authority or both, with what resolves
each. `holds clear <job-id>` takes the owner's approval code. It stops the spend counting in both:
it writes a `failed` line marked as released by the owner in the ledger, and clears the authority's hold. It does not prove the
spend failed. A ledger that does not match its seal gets no line, so the spend goes on counting there.
A signed x402 payment that can still be used is refused (`payment_still_redeemable`, exit 3) before the owner is asked, and
`holds` gives the time it can be cleared from. `reconcile` goes on looking up what was released; one it finds went through
counts again in the ledger's totals, and in the authority's, unit caps included: the cleared record is read as settled from
the next check, from the time the spend was made.

## In plain words

- A **grant** says what may be spent: chains, kinds of spend, recipients, per-transaction and 24-hour limits, and the other caps.
  Every limit is optional; one the owner did not set does not hold a spend back.
- A client (the command line, an MCP server, a library) asks to do a **job**. Inside the grant the answer is `allow`, with no
  question to anyone. Outside it the answer is `refuse`, with the reason. There is no third "ask the owner" answer. A missing price
  or a fact that cannot be checked is a refusal.
- The owner's own "ask me" choice (`--approval ask`, and purchases) is a property of the grant. The authority repeats it as
  `owner_approval: true`; the client asks the way it does today. The authority adds no prompt.
- The job is written down **before** anything is signed or sent. One writer makes every change, across every process that uses the
  same kit folder.
- When nobody can tell what happened to a spend, it is **held**: it keeps counting against the limits, however old it is, until it
  is proven settled (then it counts once, at the time it happened) or proven unable to settle (then it is released), or the owner
  clears it with a note.

## States

```
                 refuse
   reserve() ------------> refused        (nothing reserved; the same id and terms are judged again)
      |
      | allow
      v
   reserved --- dispatch() refused (stop, grant narrowed, expired) ---> refused
      |  \
      |   \--- fail(not_sent) ------------------------------------------> failed
      | dispatch()
      v
   dispatched --- settle() ------------------------------------------> settled
      |      \--- fail(cannot_settle) -------------------------------> failed
      | unknown()
      v
     held ------- settle() ------------------------------------------> settled
             \--- fail(cannot_settle) -------------------------------> failed
              \-- clearHold(by owner, note) --------------------------> failed
```

`reserved`, `dispatched` and `held` can all be moved to `held` by `unknown()` and ended by `clearHold()`.

What counts against the 24-hour limit:

| State | Counts |
|---|---|
| `dispatched`, `held` | always |
| `reserved` | for 24 hours. After that it stops counting: it was never sent. `dispatch()` checks the limits again |
| `settled` | for 24 hours from `counted_at` |
| `refused`, `failed` | never |

`settle()` without `settled_at` counts a `dispatched` job at the time it was sent, and a `held` one from now, so settling never
makes room that was not there. `settled_at` is kept between the time the job was made and now.

## The grant

`sato-agent.grant/v1`. `null` in a limit means no limit; an empty `chains` or `operations` allows nothing.

```json
{
  "schema": "sato-agent.grant/v1",
  "chains": ["base", "solana"],
  "operations": ["send", "x402", "swap"],
  "off": [],
  "assets": null,
  "payees": null,
  "max_usd_per_tx": 25,
  "max_usd_per_day": 100,
  "max_swaps_per_day": null,
  "max_turnover_usd_per_day": null,
  "max_fee_usd": null,
  "max_slippage_bps": 100,
  "unit_caps": [{ "chain": "base", "asset": "0x…", "payee": null, "per_tx_units": null, "per_24h_units": "1000000" }],
  "approval": "auto",
  "purchase_approval": "ask",
  "expires_at": null,
  "scheduled": [{ "effective_at": "2027-03-11T00:00:00.000Z", "grant": {} }]
}
```

- A dollar amount is charged at the larger of `usd` and `max_cost_usd` (fees included).
- `max_turnover_usd_per_day` counts swaps and bridges.
- `unit_caps` is the only way to allow an asset with no price (`usd: null`). The cap is for one chain and asset, and one recipient
  when `payee` is set. `per_24h_units` is counted over the same rolling 24 hours as the dollar limit: a settled spend counts for
  24 hours, and a held one until it is resolved.
- `payees` does not apply to swaps and bridges (they come back to the agent), as today.
- `scheduled` holds changes that start at a later time. The kit's own settings make none: every change applies at once.

## Jobs

```json
{
  "job_id": "caller's own id, or a UUID",
  "owner_scope": "local",
  "client": "cli | mcp | library",
  "created_at": "ISO time",
  "terms": {
    "account": null, "chain": "base", "operation": "send", "asset": "USDC", "amount_units": "5000000", "decimals": 6,
    "usd": 5, "payee": "0x…", "venue": null, "max_cost_usd": null, "min_received_units": null, "expires_at": null,
    "slippage_bps": null, "request_digest": null
  },
  "terms_digest": "SHA-256 of the terms",
  "grant_revision": 3,
  "state": "reserved",
  "reservation": { "usd_micro": 5000000, "at": "ISO time" },
  "provider_ref": null,
  "steps": [{ "at": "ISO time", "state": "reserved" }]
}
```

`slippage_bps` and `request_digest` are terms too. The same `job_id` with the same terms returns the job as it stands (with its
receipt when settled). The same `job_id` with any term changed is a `conflict`.

## What a second client must do

```js
import { createAuthority } from "./src/authority/index.js";
const authority = createAuthority();

const r = authority.reserve({ job_id, client: "mcp", terms });
// r.decision: "allow" | "existing" | "conflict" | "refuse"
// Only "allow" goes on. "existing" reports r.job.state and r.job.receipt, except that an "existing" job still "reserved"
// may be continued: dispatch() lets exactly one caller through.

const d = authority.dispatch(job_id, { terms });   // before the first signature or provider call
if (!d.ok) return;                                 // stopped, narrowed, expired, or someone else has it
// ... act once ...
authority.settle(job_id, { proof, receipt });      // proven
authority.fail(job_id, { proof: "cannot_settle" }); // proven it never can
authority.unknown(job_id, { reason });             // anything else: a timeout, an error, a node's refusal
```

- Never sign or call a provider without `dispatch()` answering `ok`. The 24-hour release of an unsent reservation rests on this.
- Never retry an unknown result under a new `job_id`.
- Use a `job_id` that stays the same across your own restarts, or you cannot find the job again.

`setGrant`, `resume` and `clearHold` take `by: "owner"`. That is a record of who the client says did it, not a check: the code
that calls them must be the owner's path.

## Stop

`stop()` on the authority, or the kit's own `sato-agent stop`, refuses every new reservation and every dispatch. The exits the
owner delegated go on: `perps close`, `perps close-all`, `perps revoke`, `passport cancel-claim` (the same list
`src/commands.js` uses). An exit must name one of them as its `operation` and no payee; it takes nothing from the limits.

## Files

In `<kit home>/authority/` (mode 0700), each file mode 0600:

- `journal.jsonl` - append-only, one change per line:
  `{"seq":4,"prev":"<SHA-256 of line 3>","type":"reserved","at":"…","key":"…","job":{…}}`. Types: `grant`, `stop`, `resume`,
  `reserved`, `refused`, `dispatched`, `released_at_dispatch`, `progress`, `unknown`, `settled`, `failed`, `hold_cleared`,
  `imported`, `adopted`. A line is fsynced before the call returns. A torn last line is dropped. Any other break in the chain, or a journal
  shorter than the snapshot says, stops the authority (`AuthorityDamaged`).
- `snapshot.json` - `sato-agent.authority-snapshot/v1`: `{ seq, head, bytes, digest, state }`. A cache, replaced whole. Deleted or
  damaged, it is rebuilt from the journal.
- The lock is `<kit home>/authority.lock`, the same kind of lock the ledger uses.

**Compaction.** Once the journal passes 1 MiB, the state is written whole to `base.json`
(`sato-agent.authority-base/v1`, the record from then on), `snapshot.json` is removed and the journal is replaced by an empty one,
in that order. A crash between any two steps reads the same state. A damaged `base.json` stops the authority.

## Importing from today's ledger

`authority.importFromLedger()` works once, on an empty authority. It reads `policy.json`, `ledger.jsonl` and the seal, and writes
none of them: limits, the history and the open spends carry over. A reservation with a finished status
is `settled`, one with `failed` is released, and everything else is `held`. A folder that is frozen (a file that does not match
its seal, an unreadable ledger line) is not imported. Perp orders are not imported (they are in no dollar total).

## Shadow mode

With `SATO_AGENT_AUTHORITY=shadow` (`doctor` says which mode is set), after the ledger has decided a send, an x402 payment or a swap
in `reserve()`, the authority is asked about the same spend from the same lines, and one line is added to
`<kit home>/authority-shadow.jsonl`:

```json
{"ts":"…","point":"send","chain":"base","usd":5,"old_decision":"allow","old_rules":[],"new_decision":"refuse","new_rules":["max_usd_per_day"],"agree":false}
```

It reserves nothing and changes nothing. A fault in it is swallowed.

A refusal made before `reserve()` is logged too (`"stage":"before_reserve"`), for every spending command; the authority is asked
over what the ledger already holds, and for `send` with the switch `on`, over its own record. Rules it does not model (a Sato
Check gate, a changed price, an approval's bound) show there as disagreements; they refuse in the command whatever it answers.
Purchases and bridges are logged at `reserve()`. A perps order that reserves is logged as not compared (`agree: null`): the authority has no perps
limits. `authority shadow-report` counts agreement by command and rule, and cuts the log to its size cap (1 MiB, newest lines
kept).

Where the two are expected to differ:

| Case | Ledger | Authority |
|---|---|---|
| A spend reserved and never sent (the command was killed before signing), more than 24 hours old | still counts it, until `reconcile` or `holds clear` resolves it | counts nothing |
| A token with no price | $0 against the limits; the owner's yes is asked by the command | refused without a unit cap or that approval. An approval of this send is passed on, in `shadow` as in `on`; a caller that reaches the ledger without the command (the library tests do) has none |

## Not covered

- **Another machine**, or another kit folder on this one: each has its own record.
- **A process that does not ask.** Anything with the same rights on this computer can read the keys and sign without the kit, or
  edit these files. The chain shows damage and a half-finished write; it does not stop a deliberate rewrite, and deleting both
  files starts an empty record.
- A client that signs without `dispatch()`.
- `pay`, `swap`, `bridge`, purchases and perps: the authority does not decide them. They have job ids from the ledger.
- A unit cap counts the record, the ledger's last 24 hours and its unfinished spends. An unpriced send
  recorded by an earlier version has no units on its ledger line, so it is not counted toward a unit cap.
- Perps limits, leverage and the prediction of what a swap will actually receive. A swap is signed only when the minimum in the
  transaction is the one on its reservation (`min_received_mismatch`); that check is in the swap path, not in the authority.
- The last check of the real transaction bytes against the job: that stays with each signer path.
