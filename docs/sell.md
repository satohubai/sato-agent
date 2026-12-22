# Selling: `sell`

An agent can charge for a service it offers. A buyer's agent asks for it over HTTP, gets a price (HTTP 402, the x402
protocol), signs a USDC payment, and asks again. Your agent has the payment checked, does the work, has the payment put on
the chain, and only then sends the result.

```
sato-agent sell serve --price 0.05 --chain base --exec "python3 summarize.py"
sato-agent sell offer --price 0.05 --chain base --json
sato-agent sell status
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
  with your user's rights and environment, and the text on its standard input comes from a stranger: treat it as data.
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
   is not sent. A buyer that disconnects while step 5 runs can be charged without receiving the result. No clear answer: 503 with `"paid": null`, the result is not sent, and `sell status` says the money may still
   have moved, so look at the chain.

Between steps 3 and 5 a buyer can move their funds away. Then the settlement fails: you did the work and were not paid.

Every payment taken in hand is a line in `sales.jsonl` in this agent's folder, apart from the spending ledger. A status is
`verified`, `delivered`, `settled`, `settle_failed` or `refunded-n/a` (verified and never settled, so there is nothing to
refund). The signed payment itself is not kept. `sell status` totals settled sales per chain and asset and never adds chains
together.

`--max-per-day` counts payments that passed the check in the last 24 hours, whatever happened after.

`sato-agent stop` stops spending. It does not stop `sell serve`; stop that with Ctrl-C or by ending the process.

## The facilitator

A facilitator is an outside service that checks a signed payment and puts it on the chain. The kit cannot do that part
itself without holding gas and signing, which receiving does not need. By default it is
`https://facilitator.payai.network` (PayAI, a third party). It sees every payment you are sent. Its terms, fees and free
allowance are its own and can change: at the time of writing its documentation gives 1,000 free credits without a key, after
which it wants an API key and paid credits. `sell` sends no API key, so a facilitator that requires one does not work with
this version. Choose another with `--facilitator <https url>`; it must list your chain under `GET /supported` for x402
version 2, scheme `exact`.

## Getting a public address

`sell serve` listens on `127.0.0.1`: only this computer can reach it. For others to pay you, you choose how the port gets a
public https address. Some options (the kit installs none of them and is not affiliated with any):

- a tunnel: Cloudflare Tunnel, ngrok, Tailscale Funnel, localtunnel;
- your own server with a reverse proxy (Caddy, nginx) in front of the port;
- running the agent on a host that already has a public address. `--host 0.0.0.0` makes it listen on every network
  interface; it then speaks plain http, so put something that does https in front.

Then give that address with `--public-url https://your.address/path`, so the offer names it. Anyone who can reach the
address can ask for the price, and each payment they send costs you one request to the facilitator.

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
- npm `@x402/core`, `@x402/evm`, `@x402/svm` 2.28.0 (the kit's own buyer; USDC's EIP-712 domain name and version)

`sell` speaks version 2 only: a version 1 buyer (`X-PAYMENT` header) is answered with the version 2 offer.
