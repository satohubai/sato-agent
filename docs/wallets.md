# Wallets

Which wallet signs for your agent. There are four kinds:

1. **The kit's own wallet** (`local`), created on your computer by `sato-agent init`. The default.
2. **A provider's server wallet** you hold the account for: Coinbase Developer Platform, Privy, Turnkey.
3. **Your phone wallet**, over WalletConnect: you approve each request on the device.
4. **Anything else**, through a command you configure.

Your addresses are shown. Private keys, API secrets and credentials are never printed or written by the kit.

## State of this version

- **The spending commands (`send`, `swap`, `pay` and the rest) sign with the wallet you chose** with `wallet use`, per family.
  `wallet list --json` says `commands_use_choice: true`. Balances, `status`, `overview`, `fund` and receiving addresses show that
  wallet too.
- You choose once, with your approval; the address is shown and pinned. After that the agent is not asked anything more: your
  limits apply as before. A wallet that shows another address signs nothing until you run `wallet use` again.
- A spend that wallet cannot sign is refused before anything is counted against your limits. The kit's own key is never used in
  its place. A wallet that can only send by itself (`sendTx`) is refused for `send` and `swap` in this version: the kit needs a
  signed transaction (`signTx`) to check before it is broadcast.
- If the choice changes while a command is running, that command signs nothing more and releases what it had reserved and not
  signed. Run it again.
- When another wallet signs, the kit still reads its own wallet file, to see that a wallet exists and to check its addresses
  against the folder's seal. The keys in that file are not used and no signer is built from them.
- These stay on the kit's own key, because they prove this kit's identity: passport and referral-name messages, and the on-chain
  agent registration. A Bitrefill login is signed by the chosen wallet, and the same wallet pays: if the choice changes in
  between, nothing is paid.
- Hyperliquid perps: the trading key stays the kit's own. The two approvals on your account are signed by your chosen EVM wallet,
  which needs `signTypedData`. While those approvals stand, `wallet use` refuses another EVM wallet: run `sato-agent perps revoke`
  first, then `wallet use`, then `perps enable`.
- Switching never deletes, exports or reads the kit's own key. Its backup still covers only the kit's own wallet, not money held
  by another wallet.
- Kinds 2, 3 and 4 are **preview**. Kinds 2 and 3 were tested only against a fake of the provider, written from its
  documentation and types: no real account, network or key was used. Kind 4 was tested with a local script.
- A Coinbase exchange account (orders, balances) is not a wallet and is not connected in this version.

## Commands

```
sato-agent wallet list
sato-agent wallet use <local|coinbase-cdp|privy|turnkey|walletconnect|external-command> <evm|solana>
sato-agent wallet pair <evm|solana>
sato-agent wallet unpair
```

`wallet use` needs your approval: it prints what changes and a one-time code, and runs again with `--approve <code>`. It
never deletes or exports the kit's own key. It needs a folder that has run `sato-agent init`.

The choice is kept in `signers.json` (a signer name and a public address per family) and sealed with the folder's other choices.
If the file is changed by anything else, every spend is refused and `wallet list` says so, until you run `wallet use` again.

Once a choice is saved, the environment cannot change it. Before that, `SATO_AGENT_SIGNER_EVM`, `SATO_AGENT_SIGNER_SVM` or
`SATO_AGENT_SIGNER` can name a signer: it is listed and described, and it signs nothing until `wallet use` has approved it.
With neither, the kit's own wallet signs.

## What each can do on its own

| Signer | Asks you each time | Who holds the key | Who can enforce a limit | Sends by itself |
| --- | --- | --- | --- | --- |
| `local` | no, inside your limits | this computer | the kit | no, the kit broadcasts |
| `coinbase-cdp` | no | Coinbase | Coinbase policies, and the kit | it can |
| `privy` | no | Privy | Privy policies, and the kit | it can |
| `turnkey` | only where a Turnkey policy needs more approvals | Turnkey | Turnkey policies, and the kit | no |
| `walletconnect` | **yes, every request** | your device | you, on the device | EVM yes, Solana no |
| `external-command` | as that wallet does | whatever the command reaches | that wallet, and the kit | if you list `sendTx` |

With nobody watching: `local` signs inside your limits. `coinbase-cdp`, `privy` and `turnkey` sign without you unless the
provider's policy asks. `walletconnect` cannot: each request waits for you on the device, so it does not suit automation. An
`external-command` wallet does what that command does. A request that waits for approval ends with exit 5 and stays counted
against your limits; `sign pending` lists it and `reconcile` asks the same wallet what became of it. A request whose outcome is
unknown stays counted and the kit does not send it again.

The kit's limits are counted by the kit's commands, not by a signer: they do not bind anyone who uses that wallet outside the
kit. `wallet list` shows the limits it could **read back**
from a provider, each with the time it was read. A limit without a time is not confirmed. A policy that was read is the
policy at that moment: the provider applies it, the kit does not check how.

## Common to the provider signers

- **Nothing is bundled.** You install the provider's own package yourself. Without it, the kit refuses and names the command.
  For a globally installed kit: `npm install -g <package>@<version>`. In a clone of the kit: `npm install --no-save <package>@<version>`.
- **Your own account and credentials**, in environment variables. Never as a command argument (the kit refuses a secret it
  finds there), never in the kit's files.
- A signed result must be your account's signature of exactly what was asked, or it is refused and nothing is broadcast.
  A transaction the provider sends by itself cannot be checked beforehand: only the account and the chain are.
- If a send's answer is lost, the result is `dispatch_unknown`. It is not sent again: look first.
- A request to only sign a transaction that gets no answer in time is `dispatch_unknown` too: your wallet may still send it
  itself, so it stays counted and is not asked again. The same goes for a signer command that fails after it started or
  answers with something the kit cannot read. A refusal the wallet states stays a refusal.

## Coinbase Developer Platform (`coinbase-cdp`)

Package `@coinbase/cdp-sdk` 1.65.0, MIT.
Docs: https://docs.cdp.coinbase.com/server-wallets/v2/introduction/quickstart

```
CDP_API_KEY_ID, CDP_API_KEY_SECRET, CDP_WALLET_SECRET
SATO_AGENT_CDP_EVM_ADDRESS       the existing EVM account to use
SATO_AGENT_CDP_SOLANA_ADDRESS    the existing Solana account to use
```

The kit creates no account. The kit's commands ask Coinbase to sign, and broadcast the transaction themselves. Coinbase's own send (`sendTx`) covers Base, Arbitrum, Polygon, Ethereum and Optimism; its send API lists no BNB Smart Chain. EVM transactions must be EIP-1559; a Solana message must be UTF-8 text. The kit sets the SDK's
`DISABLE_CDP_USAGE_TRACKING` and `DISABLE_CDP_ERROR_REPORTING` to `true` unless you set them.

**To revoke without the agent:** delete or disable the API key, or rotate the wallet secret, in the CDP portal. We found no
documented delay, and do not claim it is instant.

## Privy (`privy`)

Package `@privy-io/node` 0.43.0, Apache-2.0.
Docs: https://docs.privy.io/wallets/using-wallets/signers/revoke-wallets and
https://docs.privy.io/api-reference/idempotency-keys

```
PRIVY_APP_ID, PRIVY_APP_SECRET
SATO_AGENT_PRIVY_EVM_WALLET_ID       an existing wallet's id
SATO_AGENT_PRIVY_SOLANA_WALLET_ID
PRIVY_AUTHORIZATION_KEY              only if the wallet needs an authorization signature
```

**To revoke without the agent:** remove the signer from the wallet (the wallet's owner does this), or rotate the app secret
in the Privy dashboard. We found no documented delay for either.

If you instead gave an agent access through Privy's agent authorization, revoking the grant ends its refresh tokens at once,
but an access token already issued "remains valid until its natural expiry of up to 15 minutes"
(https://docs.privy.io/agent-wallets/agent-authorization). This adapter does not use that flow.

## Turnkey (`turnkey`)

Package `@turnkey/sdk-server` 8.12.0, Apache-2.0.
Docs: https://docs.turnkey.com (SDK: https://github.com/tkhq/sdk)

```
TURNKEY_API_PUBLIC_KEY, TURNKEY_API_PRIVATE_KEY, TURNKEY_ORGANIZATION_ID
SATO_AGENT_TURNKEY_EVM_ADDRESS
SATO_AGENT_TURNKEY_SOLANA_ADDRESS
```

Turnkey signs and the kit broadcasts. Where a policy needs more people, the result is `awaiting_approval` with an activity
id. Use a Turnkey API user with only the rights the agent needs, not a root user.

**To revoke without the agent:** delete the API key or the user in the Turnkey dashboard. We found no documented delay.

## Phone wallet (`walletconnect`)

For people who want to approve each action on MetaMask, Trust or another WalletConnect wallet. It is never chosen for you.

```
npm install -g @walletconnect/sign-client@2.26.2
SATO_AGENT_WC_PROJECT_ID      your own project id, from https://dashboard.reown.com
sato-agent wallet pair evm    prints a link; paste it into the wallet's WalletConnect screen (no QR code is drawn)
sato-agent wallet use walletconnect evm
```

The link is for you only: whoever opens it first can answer as the wallet. Each request waits up to 5 minutes. The session
is kept in `~/.sato-agent-walletconnect` (or `SATO_AGENT_WC_DIR`), outside the wallet's folder. The kit asks only for
`eth_sendTransaction`, `eth_signTypedData_v4`, `personal_sign`, `solana_signTransaction` and `solana_signMessage`, and never
asks a wallet to switch chains.

**To revoke without the agent:** disconnect the session in the wallet app. `wallet unpair` also ends it.

**Licence, read before you install.** `@walletconnect/sign-client` 2.26.2 is **not** open source under MIT or a similar
licence. It is under the WalletConnect Community License Agreement (Reown, Inc., 20 August 2025). As we read it: a
commercial licence is needed above 2,500,000 RPC calls a month or 500 monthly active users, Reown can change those
thresholds, the client is to connect to Reown's own gateway unless Reown approves otherwise, redistribution needs the
licence and its copyright notice, and no trademark rights are granted. Read the licence in the package yourself; this is not
legal advice. The kit does not ship it: you install it, with your own project id, and its terms are between you and Reown.

## A command you configure (`external-command`)

Connects a wallet the kit has no adapter for: a wallet's own command-line tool wrapped in a short script, or a signing
service. Set `SATO_AGENT_EXTERNAL_SIGNER` to the path of a JSON file that only you can write (`chmod 600`):

```json
{
  "evm": {
    "command": ["/usr/local/bin/my-signer", "--profile", "agent"],
    "address": "0x…",
    "ops": ["signTx", "signTypedData", "signMessage"],
    "custody": "app",
    "approval": "none",
    "chains": ["eip155:8453"],
    "timeout_ms": 60000,
    "env": ["MY_SIGNER_TOKEN"]
  }
}
```

`command`, `address` and `ops` are required. `ops` is any of `signTx`, `sendTx`, `signTypedData`, `signMessage`. `custody`
and `approval` are your own statement; the kit cannot check them.

The kit runs the command with no shell, with only `PATH`, `HOME`, `LANG` and the names in `env`. Put no secret in `command`.
It writes one JSON request to standard input:

```json
{ "schema": "sato-agent.signer-command/v1", "op": "signTx", "family": "evm", "address": "0x…",
  "requestId": "…", "intentDigest": "…", "payload": { } }
```

Large numbers are decimal strings; bytes are `{ "base64": "…" }`. `op` can also be `lookup`, with `payload: { "ref": "…" }`.

The command prints exactly one JSON object and exits 0. Anything else (more text, more fields, a non-zero exit after it
started) counts as an unknown outcome.

| Answer | Fields |
| --- | --- |
| `{"status":"signed","payload":"…"}` | hex for EVM, base64 for Solana |
| `{"status":"sent","ref":"…"}` | the transaction hash or signature |
| `{"status":"awaiting_approval","ref":"…"}` | |
| `{"status":"refused","by":"policy","reason":"…"}` | `by` is `policy`, `person` or `adapter` |
| `{"status":"dispatch_unknown","ref":"…"}` | it may have gone out |

Its error output is discarded.
