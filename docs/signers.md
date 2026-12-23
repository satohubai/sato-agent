# Signers

`src/signers/` is one interface over "who signs": the kit's own wallet, or an account you already have.

## State of this version

- Every signature the kit's wallet keys make goes through an adapter here, and every request names a **purpose** and says what it
  is for. A request with no purpose, or one that does not fit what it declares, is refused and nothing is signed.
- The adapters: `local` (the kit's wallet), `hyperliquid-agent` (the Hyperliquid trading key that `perps enable` approves, which
  signs order actions and nothing else), and two that wrap an account of your own (EVM and Solana).
- The spending commands sign with the wallet the owner chose with `wallet use` (the provider adapters are in
  [wallets.md](wallets.md)). Its approved address is checked when the signer is opened and again before every signature. The
  ledger row records the signer and address, and `reconcile` and `sign pending` ask that one, whatever is chosen later. Passport
  and referral-name messages and the agent registration are signed by the kit's own key. The package exports no module.
- The Coinbase exchange commands do not sign with a wallet. They authenticate with the owner's API key (`src/exchange/`) and do not
  go through this interface.

`status`, `doctor` and `overview` print, for each family (EVM and Solana): which signer, its address, who holds the key, the key
store (`file` or `keychain`), and each limit on record with who enforces it. `doctor` makes no network call for it, and `doctor` and
`overview` take the addresses they already read, so printing this opens no key.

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

`describeSigner(adapter)` also reports `key_store` for the local signer, and null where the kit does not keep the key.

The limits the local signer reports are the ones the kit's commands apply when they reserve a spend. The key itself enforces none
of them.

Every sign or send takes `(payload, { requestId, intentDigest, purpose, expect })` and ends in exactly one of:

| Result | Meaning |
| --- | --- |
| `{ status: "signed", payload }` | Signed, and checked against what was asked. Nothing has been broadcast. |
| `{ status: "sent", ref }` | The wallet broadcast it itself. |
| `{ status: "awaiting_approval", ref }` | Someone has to approve it. Ask again with `lookup(ref, { op, payload })`. |
| `{ status: "refused", by: "policy" \| "person" \| "adapter", reason }` | Nothing was broadcast by the kit. |
| `{ status: "dispatch_unknown", ref? }` | It may have gone out. Do not send it again before finding out. |

No adapter method throws for a refusal.

`requestId` is the spending command's job id, so a signer outside the kit can tell a repeat from a new request. A job that needs
more than one signature adds what the step is (`<job>:approve`, `<job>:reset`, `<job>:swap`, `<job>:order`, `<job>:leverage`,
`<job>:close:<coin>`). A signature that belongs to no spend (a sign-in, a passport message) gets an id made from what is asked.

| Method | `payload` in | `payload` out |
| --- | --- | --- |
| evm `signTx` | a complete transaction: `chainId`, `to`, `nonce`, `gas`, fees | signed serialized transaction (hex) |
| evm `sendTx` | at least `chainId` and `to` | (`ref` = transaction hash) |
| evm `signTypedData` | `{ domain, types, primaryType, message }` | signature (hex) |
| evm `signMessage` | a string or `{ raw }` | signature (hex) |
| svm `signTx` / `sendTx` | wire transaction bytes, or `{ transaction, partial }` | signed wire bytes / (`ref` = signature) |
| svm `signMessage` | bytes | 64-byte signature |

## What each purpose checks

The checks are in `src/signers/purposes.js`. `expect` comes from the plan the command built, not from the payload. No check calls
the network or counts a spending limit. No EVM check bounds the gas limit or the gas price.

| Purpose | Checked before the signer is asked | Not checked here |
| --- | --- | --- |
| `evm_transfer` | chain, recipient, token or native coin, exact amount; a native payment carries no call data | the fee |
| `evm_approve_exact` | chain, token, spender, the exact amount; never unlimited; no native value | what the spender does with it |
| `evm_swap` | chain, the pinned router, the router's `swap` call: it pays the signing wallet, and sells and buys the declared tokens for the declared amount; no allowance or token transfer | the minimum received, and what the router and its executor do inside the call |
| `evm_bridge` | chain, the contract called, the native value; no allowance or token transfer | the order itself: where the money arrives and how much |
| `erc8004_register` | chain, the registry address, no value, one of the registry's register, set-URI and set-wallet calls | the call's arguments |
| `purchase_payment` (EVM) | chain, the contract or token paid; a token transfer is at most the total; any other call carries no value and grants no allowance | who receives, and what the merchant's contract does |
| `purchase_payment` (Solana) | only the declared token leaves, at most the total; SOL at most what was declared; no delegation; at most two token accounts opened at the wallet's cost | who receives |
| `erc8004_agent_wallet` | the proof names this wallet, the declared agent, the chain and its registry | the deadline |
| `x402_payment_authorization` | token contract, chain, payer is this wallet, payee, amount, latest expiry | the nonce, and what the server delivers |
| `solana_transfer`, `solana_pay`, `x402_solana_payment` | one transfer of the declared asset and amount to the declared recipient, from the wallet's own account; a priority fee of at most 0.005 SOL; a memo only for the last two | the memo's text |
| `solana_swap` | no token moves outside the router; SOL is only wrapped into the wallet's own account, at most the amount sold; token accounts opened are the wallet's own; the wallet's account for the bought token is in the transaction (when buying a token) | the router's instructions and the minimum received (`src/swap/` reads and simulates them) |
| `passport_join`, `passport_action` | the Sato Passport title and domain, the declared action, this wallet | the other lines |
| `referral_name` | the six-line message: action, name, this signer, the declared payout address | the sixth line |
| `bitrefill_login` | Bitrefill's host, this address, one URI line on that host | the other lines |
| `hyperliquid_action` | the hash of the order action the command built, and the network (mainnet or testnet) | what the hash stands for: the order is judged where it is built (`src/perps/`) |
| `hyperliquid_agent_approval` | the network and the trading key approved | the key's name and lifetime |
| `hyperliquid_builder_fee_approval` | the network, the builder and the fee rate | |

## The owner's stop

The owner's stop refuses every signature, with any signer, with three exits that stay open and are checked against the payload:
closing or cancelling on Hyperliquid, revoking what `perps revoke` revokes, and cancelling a Sato Passport claim.

## Taking back a job's own approval after the wallet choice changed

A changed wallet choice stops every later signature of that command, with one exception. A swap or bridge whose EVM approval is
already signed may still ask for `<job>:reset`, approve(spender, 0), on the same token and spender as the job's ledger row, signed by
the wallet recorded on that row. If that wallet cannot be opened, the ledger row says so, and `overview` and `sign pending`
(`open_allowances`) show the token, spender, amount and holding wallet, with how to remove it from that wallet. The owner's stop
still refuses the reset.

## A request still open at the signer

A command that gets `awaiting_approval` or `dispatch_unknown` keeps the spend counted and records the signer and its reference.

- `sato-agent sign pending` lists those (MCP tool: `sign_pending`). It only looks.
- `sato-agent reconcile`, given that adapter from code, calls `lookup(ref)`: `refused` (declined, expired) gives the reservation
  back and records why; every other answer, a signature the kit did not send included, leaves it counted. From the command line,
  which cannot connect another signer in this version, the owner approves or declines it in the signer.
- `sato-agent sign release <id>` is the owner's way out when a request is stuck. It needs the owner's one-time approval code, in
  every approval mode. It stops the kit counting the spend and writes to the ledger who released it. **It does not prove the request
  was not signed**, and it does not cancel anything at the signer: if the signer still approves it and can send it, the money can
  move. Decline it in the signer first.
- With the spending authority on (`SATO_AGENT_AUTHORITY=on`), such a `send` is held there as well.

## Rules

- A capability the adapter lacks is refused ("this wallet cannot ..."). The kit's own key is never used in its place.
- The request is copied before the signer sees it. A signed result must be the same account's signature of the same
  bytes, or it is refused and there is nothing to broadcast. A wallet that adds its own instructions or changes the fee
  is refused for that reason.
- Smart-account (contract) signatures cannot be checked by this version, so they are refused.
- `sendTx` cannot be checked after the wallet has changed it: the purpose, the account and the chain are checked before the call, and
  nothing afterwards. Prefer `signTx`.
- **No spending limit is counted in an adapter.** The kit's commands reserve a spend against the owner's limits before
  they ask for a signature; code that calls an adapter directly gets the purpose check and the stop, and no limit.
- No contract creation, `authorizationList` (EIP-7702) or blob transaction goes through an adapter.
- A signer's own error text is not repeated, only the error's name.

## Honest limits

- The tests that keep signing inside `src/signers/` (`test/stop-sites.test.js`, `test/bitrefill.test.js`) search the source text for
  signing calls, key reads and imports. They are pattern tests, not a process boundary: code running in the same process, or anyone
  who can read the agent folder, can reach a key stored there.
- A router's or contract's internal behaviour is not bounded by the swap or bridge purpose. The amount of a token that can leave is
  capped by the exact approval.
- A purchase binds the total, the contract and the token, not the recipient.
- A Hyperliquid order signature binds the action's hash and the network.
- A signer outside the kit enforces whatever it enforces. `custody`, `approval` and `limits` are your statement about your wallet.
  The kit shows them; it cannot check them.

## Your own account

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

Without `adapters`, the signer is the owner's `wallet use` choice, which the environment cannot override. Before any choice is
saved, `SATO_AGENT_SIGNER_EVM` / `_SVM` or `SATO_AGENT_SIGNER` name a signer that can be described and signs nothing. With
neither, the kit's own wallet ([wallets.md](wallets.md)).

## A new adapter

Build it on `createAdapter` (`src/signers/adapter.js`), look for the stop right before each call that signs, add those
lines to `test/stop-sites.test.js`, and run the shared fixtures with a fake of your provider:
`runSignerConformance` in `test/signer-fixtures.js`.
