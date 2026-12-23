# Signers

`src/signers/` is one interface over "who signs": the kit's own wallet, or an account you already have.

State of this version: every Solana signature the kit makes goes through an adapter, and so do an EVM send (`send` of the
native coin or a token, and a stablecoin checkout), the exact approvals a swap or bridge makes (and their reset to
zero), an EVM swap, a bridge order, a purchase payment and an x402 payment authorization (which includes a gift card
payment), on either chain the Sato Passport join and single-wallet actions and the referral name requests, and the
ERC-8004 registration, registration-file and payment-wallet transactions with the set-wallet proof (each transaction is
held to the chain's registry address, the proof to the declared agent, this wallet and that registry), and the Bitrefill
sign-in (held to Bitrefill's host, this wallet's address and one URI line on that host). Hyperliquid still signs with the
kit's own keys as before. There is no
CLI flag to choose a signer, and the package exports no module, so an outside adapter can only be built by code inside the
package.

For an EVM swap the signer is given the token sold and its amount, the pinned router and the token bought, and reads the
router's `swap` call before anything is signed: another receiver than the signing wallet, another token or another amount
is refused, and so is a call that is not that function. This does not bound what the router and the contract it hands the
tokens to do inside the call. The amount of a token that can leave is capped by the exact approval, and the minimum
received is checked by the kit's own reading of the call and its simulation (`src/swap/`), not by the signer.

For an x402 authorization the signer is given the token contract, the payee, the amount and the latest expiry it may
carry (now plus the window the chain allows), from the kit's own reservation and never from what the server sent back.

For a bridge order the signer is given the amount, DlnSource and the native coin the order may carry. It does not read
the order itself: where the money arrives, and how much, is checked by `src/bridge/` before the request is made.

## The interface

An adapter is `{ id, family: "evm" | "svm", address(), capabilities(), status(), signTx, sendTx, signTypedData, signMessage, lookup }`.
All are async. The shapes are in `src/signers/types.js`.

`capabilities()` returns:

```js
{ chains: ["eip155:8453"], signTx: true, sendTx: false, signTypedData: true, signMessage: true,
  custody: "local" | "provider" | "owner-device" | "app",
  approval: "none" | "per-tx" | "over-policy",
  limits: [{ enforcedBy: "chain" | "provider" | "kit" | "person", kind: "per-tx", value: "25 USD per 24 hours", readAt: "..." }] }
```

`status()` is `ready`, `needs-auth`, `revoked` or `unavailable`.

`describeSigner(adapter)` also reports `key_store` (`file` or `keychain`) for the local signer, and null where the kit does not
keep the key.

Every sign or send takes `(payload, { requestId, intentDigest })` and ends in exactly one of:

| Result | Meaning |
| --- | --- |
| `{ status: "signed", payload }` | Signed, and checked against what was asked. Nothing has been broadcast. |
| `{ status: "sent", ref }` | The wallet broadcast it itself. |
| `{ status: "awaiting_approval", ref }` | Someone has to approve it. Ask again with `lookup(ref, { op, payload })`. |
| `{ status: "refused", by: "policy" \| "person" \| "adapter", reason }` | Nothing was broadcast by the kit. |
| `{ status: "dispatch_unknown", ref? }` | It may have gone out. Do not send it again before finding out. |

No adapter method throws for a refusal.

A command that gets `awaiting_approval` or `dispatch_unknown` keeps the spend counted and records the signer and its reference.
`sato-agent sign pending` lists those. `reconcile`, given that adapter from code, calls `lookup(ref)`: `refused` (declined,
expired) gives the reservation back and records why; every other answer, a signature the kit did not send included, leaves it
counted. `canLookup` is false for a wallet with no `lookup`; then, and from the command line (which cannot connect another
signer in this version), the owner approves or declines it in the signer. It stays counted in the 24-hour total.

| Method | `payload` in | `payload` out |
| --- | --- | --- |
| evm `signTx` | a complete transaction: `chainId`, `to`, `nonce`, `gas`, fees | signed serialized transaction (hex) |
| evm `sendTx` | at least `chainId` and `to` | (`ref` = transaction hash) |
| evm `signTypedData` | `{ domain, types, primaryType, message }` | signature (hex) |
| evm `signMessage` | a string or `{ raw }` | signature (hex) |
| svm `signTx` / `sendTx` | wire transaction bytes, or `{ transaction, partial }` | signed wire bytes / (`ref` = signature) |
| svm `signMessage` | bytes | 64-byte signature |

## Rules

- A capability the adapter lacks is refused ("this wallet cannot ..."). The kit's own key is never used in its place.
- The request is copied before the signer sees it. A signed result must be the same account's signature of the same
  bytes, or it is refused and there is nothing to broadcast. A wallet that adds its own instructions or changes the fee
  is refused for that reason.
- Smart-account (contract) signatures cannot be checked by this version, so they are refused.
- `sendTx` cannot be checked before it is broadcast: only the account and the chain are checked beforehand. Prefer `signTx`.
- The owner's stop refuses every signature, with any signer.
- **No spending limit is counted in an adapter.** The kit's commands reserve a spend against the owner's limits before
  they ask for a signature; code that calls an adapter directly gets the stop and nothing else.
- No contract creation, `authorizationList` (EIP-7702) or blob transaction goes through an adapter.
- A signer's own error text is not repeated, only the error's name.

## Your own account

`custody`, `approval` and `limits` are your statement about your wallet. The kit shows them; it cannot check them.

A viem account (local, or from a provider):

```js
import { createExternalEvmAdapter } from "./src/signers/external-evm.js";
const adapter = createExternalEvmAdapter(account, { custody: "app", chains: ["base"] });
```

A Coinbase AgentKit wallet provider: hand over its viem signer, not the provider itself (the provider's own send methods
have other shapes).

```js
const adapter = createExternalEvmAdapter(walletProvider.toSigner(), { custody: "provider" });
```

A viem wallet client with an account works too. Its methods exist whether or not the wallet behind it allows them, so
such a wallet may still refuse at the time of the call. With a browser or hardware wallet (a JSON-RPC account), the
chain is checked by viem before anything is asked.

A Solana signer: `publicKey` (base58, 32 bytes, or an object that prints as base58), and any of
`signTransaction({ transaction, chain })`, `signAndSendTransaction({ transaction, chain })`, `signMessage({ message })`,
with bytes, as the Wallet Standard features take them (`chain` is `solana:mainnet`). A web3.js keypair or adapter takes
objects instead of bytes, so wrap it:

```js
const signer = {
  publicKey: wallet.publicKey.toBase58(),
  signTransaction: async ({ transaction }) => (await wallet.signTransaction(VersionedTransaction.deserialize(transaction))).serialize(),
};
```

Choosing between them:

```js
import { isRefusal, resolveSigner } from "./src/signers/select.js";
const signer = await resolveSigner({ chain: "base", need: ["signTx"] }, { adapters: { evm: adapter } });
if (isRefusal(signer)) console.log(signer.reason, signer.missing);
```

Without `adapters`, the kit's own wallet is used (`SATO_AGENT_SIGNER`, default `local`, the only name there is so far).

## A new adapter

Build it on `createAdapter` (`src/signers/adapter.js`), look for the stop right before each call that signs, add those
lines to `test/stop-sites.test.js`, and run the shared fixtures with a fake of your provider:
`runSignerConformance` in `test/signer-fixtures.js`.
