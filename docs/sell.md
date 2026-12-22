# Selling: `sell`

An agent can charge for a service it offers. A buyer's agent asks for it over HTTP, gets a price (HTTP 402, the x402
protocol), signs a USDC payment, and asks again. Your agent has the payment checked, does the work, has the payment put on
the chain, and only then sends the result.

```
export SATO_AGENT_X402_FACILITATOR=https://...    # you choose one; there is no default (see below)
sato-agent sell serve --price 0.05 --chain base --exec "python3 summarize.py"
sato-agent sell offer --price 0.05 --chain base --json
sato-agent sell status
sato-agent sell resolve <sale id>
```

You set the price once, and if you want a ceiling, `--max-per-day`. There is no question per sale.

## What you sell

Exactly one of these:

| Flag | A paid request gets | Buyers call it with |
|---|---|---|
| `--exec "<command>"` | what the command prints. The request body arrives on standard input. | POST (GET works too) |
| `--proxy http://127.0.0.1:<port>/path` | that server's 200 answer. It gets the method, body, content type and query (not a parameter your address already sets). | POST or GET |
| `--file <path>` | the file as it is at the moment of the sale | GET |

- `--exec` is split into arguments when `sell serve` starts. No shell runs, so there are no pipes, `~`, variables or
  wildcards, and nothing from a request reaches the command line. Put anything more in a script of your own. The command runs
  with your user's rights, so it can read and write what you can, and the text on its standard input comes from a stranger:
  treat it as data.
- The command does **not** get your environment. It gets `PATH`, `LANG`, a `HOME` that is an empty temporary folder
  removed after the run (on Windows also `SystemRoot`), and the variables you name: `--env OPENAI_API_KEY --env VIRTUAL_ENV`.
  A tool that reads its settings from your home folder (a version manager, a CLI's sign-in) needs a `--env` for where they
  are, or a script that sets it. `--env SATO_AGENT_X402_FACILITATOR_KEY` is refused. What the command prints is what is
  sold, so name only what it needs.
- Limits: request and output 1 MB, file 10 MB, 4 sales worked on at once, 45 seconds of work (25 on Solana, where a signed
  payment lives about a minute). A buyer that stops waiting before the result is ready is not charged.
- A file inside this agent's folder, or any `.sato-agent*` folder, is never sold: the wallet's keys are there. That check
  reads the path, not the content, so do not copy anything secret into what you sell.

## Who is paid

This agent's own address on that chain, or `--to <address>`. Receiving signs nothing: `sell` reads the address and never
opens the wallet file.

## The order of a sale

1. No payment: 402 with the offer.
2. The payment's amount, asset, network and payee are compared with the offer. A payment that was used before is refused.
3. The facilitator **verifies** it. Not valid: 402, and no work is done.
4. The work runs. It fails: 502, the payment is never settled.
5. The facilitator **settles** it. Settled: 200 with the result. Settlement failed: 402 with `"paid": false`, and the result
   is not sent. No clear answer: 503 with `"paid": null`, the result is not sent, and `sell status` counts the sale as
   unresolved (see `sell resolve` below). A buyer that disconnects while step 5 runs can be charged without receiving the
   result.

Between steps 3 and 5 a buyer can move their funds away. Then the settlement fails: you did the work and were not paid.

Every verified payment is a line in `sales.jsonl` in this agent's folder, apart from the spending ledger. A status is
`verified`, `delivered`, `settled`, `settle_failed`, `not_settled` (`sell resolve` found that it cannot happen) or
`refunded-n/a` (verified and never settled, so there is nothing to refund). The signed payment itself is not kept. A payment
that did not verify is a `refused` line, at most one a minute for each payer. `sell status` totals settled sales per chain
and asset and never adds chains together.

`--max-per-day` counts payments that passed the check in the last 24 hours, whatever happened after.

## A settlement that is unknown: `sell resolve`

```
sato-agent sell resolve <sale id, or its transaction or nonce> [--json]
```

It reads the chain for the buyer's payment to you and writes what it finds to the seller's ledger. It signs and sends nothing,
and it does not ask the facilitator: x402 has no call that asks how a settlement went, and calling `/settle` again would ask
for money to move.

- EVM: `settled` when the token's own `AuthorizationUsed` event for this payment is followed by a transfer of the price to
  you. `not_settled` when the authorization expired unused (by a finalized block's time), was cancelled, or was used without
  paying you.
- Solana: `settled` when a finalized transaction carrying the same message is in your USDC account's history. `not_settled`
  when that transaction failed, or its blockhash has expired and the history holds no such transaction.
- Otherwise it stays unknown, and the answer says why (for example: the authorization can still be used until a time).

It uses the same RPC settings as the rest of the kit (`SATO_AGENT_BASE_RPC` and the others, `SATO_AGENT_SOLANA_RPC`). What it
says about a chain is only as good as that node's answers.

## Junk requests

A request with no payment, and a payment that is refused, cost you a line of work and, for a refused payment, possibly a
credit at the facilitator. Each is limited to 30 a minute from one address and 120 a minute in all
(`--max-unpaid-per-minute <n>` sets the first; the second is four times it). Past that the answer is 429 and the facilitator is
not asked. A payment that verifies does not use up the second limit. Behind a tunnel or a proxy every buyer has the same
address, so raise the number if you expect many.

## Stopping

`sato-agent stop` stops this agent from spending. **It does not stop `sell serve`**: selling spends nothing. Stop it with
Ctrl-C, or send the process SIGINT or SIGTERM. It takes no new requests, finishes the sales in hand (for at most two minutes)
and ends.

## The facilitator

A facilitator is an outside service that checks a signed payment and puts it on the chain. The kit cannot do that part
itself without holding gas and signing, which receiving does not need. **The kit picks none.** Name one with
`--facilitator <https url>` or `SATO_AGENT_X402_FACILITATOR`; `sell serve` does not start without it. It sees every payment
you are sent, and its terms, fees and free allowance are its own and can change.

It must list your chain under `GET /supported` for x402 version 2, scheme `exact`; `sell serve` checks that at start.

### Some that listed a mainnet chain `sell` supports

Read on 22 December 2026 from Sato Hub's record of each facilitator's `/supported` answer (the Hub tool
`onchain_agent_get_x402_facilitators`, MCP server `https://satohub.ai/api/mcp`). In alphabetical order, not a ranking and not
a recommendation; the kit is not affiliated with any. `sato-agent research chain <chain>` shows what Sato Hub records now.

| Facilitator | URL to give | Listed (of base, arbitrum, polygon, solana) |
|---|---|---|
| 0xarchive | `https://facilitator.0xarchive.io` | base |
| Dexter | `https://x402.dexter.cash` | base, arbitrum, polygon, solana |
| Elsa | `https://facilitator.heyelsa.build` | base |
| fretchen | `https://facilitator.fretchen.eu` | base |
| GoPlausible | `https://facilitator.goplausible.xyz` | base, solana |
| Kobaru | `https://gateway.kobaru.io` | base, solana |
| OpenFacilitator | `https://pay.openfacilitator.io` | base, solana |
| PayAI | `https://facilitator.payai.network` | base, arbitrum, polygon, solana |
| Polygon | `https://x402.polygon.technology` | polygon |
| Primer | `https://x402.primer.systems` | base |
| Ultravioleta DAO | `https://facilitator.ultravioletadao.xyz` | base, arbitrum, polygon, solana |
| World.fun | `https://facilitator.world.fun` | base, polygon |

`https://www.x402.org/facilitator` listed test networks only, which `sell` does not sell on. Coinbase's CDP facilitator was not
read (it needs a key to ask). The x402 documentation keeps its own list: https://docs.x402.org/dev-tools/facilitators

### A facilitator key

Set `SATO_AGENT_X402_FACILITATOR_KEY` if your facilitator takes a fixed key as `Authorization: Bearer <key>` (the form that,
for example, [Fireblocks](https://developers.fireblocks.com/docs/x402-facilitator-operations) and the
[OpenZeppelin Relayer](https://docs.openzeppelin.com/relayer/guides/stellar-x402-facilitator-guide) document). The kit sends
it to the facilitator you named and nowhere else, and takes it out of whatever the facilitator answers before anything is
logged or recorded. Check your facilitator's own documentation: one that wants another header, or a token you sign for each
request, does not work with this version. PayAI's documentation asks for a signed token once its free credits are used
(https://docs.payai.network/x402/facilitators/authentication), and so does Coinbase CDP.

## Getting a public address

`sell serve` listens on `127.0.0.1`: only this computer can reach it. For others to pay you, you choose how the port gets a
public https address. Some options (the kit installs none of them and is not affiliated with any):

- a tunnel: Cloudflare Tunnel, ngrok, Tailscale Funnel, localtunnel;
- your own server with a reverse proxy (Caddy, nginx) in front of the port;
- running the agent on a host that already has a public address. `--host 0.0.0.0` makes it listen on every network
  interface; it then speaks plain http, so put something that does https in front.

Then give that address with `--public-url https://your.address/path`, so the offer names it. Anyone who can reach the
address can ask for the price, and each payment they send can cost you a request to the facilitator (see "Junk requests").

## Being listed

`--discoverable --public-url https://...` adds the x402 "Bazaar" discovery metadata to the offer: how to call the service,
and `--name` and `--description`. The kit calls no directory. A buyer's software sends the metadata back with its payment,
and a facilitator that keeps a directory may list the service once it has processed a payment for it, so **not before a
first settled payment**. Whether a directory lists you, and whether anyone buys, is not promised.

## What was read to build this (22 December 2026)

x402 version 2. Field names, headers and calls:

- https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v2.md (`PaymentRequired`, `accepts`,
  `PaymentPayload`, facilitator `/verify`, `/settle`, `/supported`, `SettlementResponse`)
- https://github.com/x402-foundation/x402/blob/main/specs/transports-v2/http.md (headers `PAYMENT-REQUIRED`,
  `PAYMENT-SIGNATURE`, `PAYMENT-RESPONSE`; status codes)
- https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_evm.md (EIP-3009 authorization)
- https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_svm.md (`extra.feePayer`, partly signed
  transaction)
- https://github.com/x402-foundation/x402/blob/main/specs/extensions/bazaar.md
- https://docs.x402.org/core-concepts/facilitator and https://docs.x402.org/dev-tools/facilitators.md
- https://docs.payai.network/x402/facilitators/introduction, and `GET https://facilitator.payai.network/supported`
- https://docs.payai.network/x402/facilitators/authentication, the Fireblocks and OpenZeppelin pages above
- USDC's `AuthorizationUsed` and `authorizationState` (EIP-3009: https://eips.ethereum.org/EIPS/eip-3009)
- npm `@x402/core`, `@x402/evm`, `@x402/svm` 2.28.0 (the kit's own buyer; USDC's EIP-712 domain name and version)

`sell` speaks version 2 only: a version 1 buyer (`X-PAYMENT` header) is answered with the version 2 offer.
