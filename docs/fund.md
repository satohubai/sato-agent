# Funding your agent

```
sato-agent fund                                  # USDC on Base
sato-agent fund --chain solana --amount 25       # 25 USDC on Solana
sato-agent fund --chain base --asset native      # ETH for gas on Base
sato-agent fund --no-qr
sato-agent fund --json
```

`fund` shows:

- the agent's receive address on that chain;
- the exact asset and network to send, with the token contract or mint;
- a payment link (EIP-681 on EVM chains, Solana Pay on Solana);
- a QR code of that link, drawn in the terminal.

It buys nothing, signs nothing and calls no on-ramp. It opens no wallet file: the address comes from the folder's seal.
If the seal and the ledger name different wallets, it shows no address.

## Before you send

- Send only on the network shown. An EVM address is the same on every EVM chain, so money sent on another chain does not arrive where the agent is looking.
- Send a little of the chain's own coin too (`--asset native`). Gas is paid with it.
- On BNB Chain the USDC listed is Binance-Peg USDC, not Circle's. The kit's usual stablecoin there is USDT.
- Not every wallet reads payment links the same way. After scanning, check the address, asset, network and amount in your wallet against what `fund` printed.
- For a first transfer, send a small amount and check it with `sato-agent balance`.

## The QR code

The kit draws it itself (byte mode, error correction level M). On a terminal with colour it is black on white. Without
colour (a pipe, or `NO_COLOR`) it is drawn for a dark background; if your camera cannot read it on a light background,
use the link or `--no-qr`.

## For an agent

The MCP tool `fund` returns the address, asset, network and link. It draws no QR code and changes nothing.

## Buying with a card or bank transfer

The kit has no built-in on-ramp. These are places an owner can use on their own. This list was written on 2026-12-22.
The kit has no integration or affiliate arrangement with any of them, and has not checked their fees, limits or which
countries and chains they serve today.

- A centralised exchange where you already have an account (for example Coinbase, Kraken or Binance): buy USDC there,
  then withdraw to the address above, choosing the same network.
- A card or bank on-ramp service (for example MoonPay, Transak or Ramp Network): choose the asset and network, and give
  it the address above.

Type each service's address yourself, and do not follow a link someone sent you. A hosted on-ramp link from the kit is a
later step and does not exist yet.
