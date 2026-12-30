// The words of `sato-agent help`, and the chains each command takes. Nothing here reads a file or can sign.

import { chainKeys, chainsWith, getChain, labelList, labelOf, majorSymbols, orList, pipeList } from "../chains.js";
import { reasonFor } from "../coverage/chains.js";
import { BRIDGE_SOURCES, REFERRAL_SHARE_PERCENT } from "../facts.js";
import { PERPS_HELP } from "../perps/terms.js";
import { PRICE_USAGE } from "../price-preview.js";
import { RESEARCH_HELP } from "../research/index.js";
import { home } from "../store.js";
import { VERSION } from "../version.js";

// The chains a command takes, as `a|b` in its usage line: from the registry's feature flags (src/chains.js).
export const CHAIN_ALL = pipeList(chainKeys());
export const CHAIN_SEND = pipeList(chainsWith("send"));
export const CHAIN_SWAP = pipeList(chainsWith("swap"));
export const CHAIN_PAY = pipeList(chainsWith("x402"));
export const CHAIN_BRIDGE_FROM = pipeList(BRIDGE_SOURCES);
export const CHAIN_BRIDGE_TO = pipeList(chainKeys().filter((k) => reasonFor(k, "bridge_to") === null));
export const CHAIN_BUY = pipeList(chainsWith("checkout"));
export const CHAIN_ORDER = pipeList(chainsWith("amazon"));
export const CHAIN_SET = `${CHAIN_ALL}|${chainKeys().join(",")}`;

 // policy set --chains: one chain, or a comma-separated list
export const CHAIN_REGISTER = pipeList(chainsWith("register"));
export const SWAP_MAJORS = chainsWith("swap").map((k) => `${orList(majorSymbols(k))} on ${labelOf(k)}`).join("; ");

 // "USDC, ETH or WETH on Base; …"
// The stablecoin a send uses where it is not USDC: "USDC (USDT on BNB Chain)".
export const SEND_STABLE = `USDC${chainsWith("send").filter((k) => getChain(k).defaultStable !== "USDC").map((k) => ` (${getChain(k).defaultStable} on ${labelOf(k)})`).join("")}`;

/** "ETH, BNB, POL, SOL": the coin each chain sends natively, for the help text. */
export function nativeSymbols() {
  return [...new Set(chainsWith("send").map((k) => getChain(k).native.symbol))].join(", ");
}

export const HELP = `sato-agent ${VERSION}: an onchain wallet for an always-on agent, with the owner's limits

  init                                   create this agent's own wallet (never replaces one)
  backup [--to <file>]                   the wallet's two private keys and addresses, for the owner to keep OUTSIDE this
                                         computer. The wallet needs the keys to sign; the risk is sending them to someone
                                         else. --to writes them to a new file only its owner can read, outside any git
                                         repository, and prints the path and the addresses, no key. --reveal prints them on
                                         screen, only to a person at a terminal (refused for a pipe, --json or under \`mcp\`).
                                         Without a flag it explains both and prints no key. Each backup is recorded in the ledger
  restore [--from <file>]                put a wallet back from the owner's backup: the same wallet into its own folder,
  init --import                          or into a new folder. A folder that holds or held another wallet never takes this
                                         one. The key is read from the file or from standard input, never from the command line
  keys migrate --to keychain|file        (preview for the keychain) move the private keys into the keychain (macOS, or Linux
                                         with secret-tool; it must be unlocked to sign), or back into wallet.json (mode 600).
                                         The addresses stay; no key is printed; running it again finishes a move that was cut
                                         off. New wallets use the file unless SATO_AGENT_KEYSTORE=keychain
  repair                                 after a freeze (ledger_tampered, policy_tampered): only when the owner asks. Puts
                                         back the last recorded limits and keeps every file it finds (it never resets the
                                         24-hour total). The agent can spend again as soon as it is done
  stop                                   end every new spend from this folder at once: anyone may run it, it needs no approval
                                         and no network, and it works with damaged files. Nothing new is signed or sent, also
                                         not what was previewed or approved before. Lookups, reconcile, backup, policy set and
                                         closing perps positions keep working. It covers this folder on this computer only. A
                                         process on a version from before \`stop\` existed does not see it: end that process. What
                                         was already sent cannot be taken back; reconcile shows what became of it
  resume [--approve <code>]              end the stop, with the owner's approval. Without --approve it changes nothing: it prints
                                         what it would do and stops with exit 5 and a one-time code. Approval codes from before
                                         it no longer work. It never ends a freeze. The kit cannot tell who types a
                                         command, and whoever can write to this folder could take the stop away by hand
  address                             the wallet address(es) for this agent's chain(s)
  balance                                stablecoin + gas balance on this agent's chain(s)
  policy show
  policy set [--chains <${CHAIN_SET}>|all] [--per-tx <usd|none>] [--per-day <usd|none>]
             [--allow <addr,addr> | --allow any] [--check-gate off|no|caution]
             [--on-check-unavailable allow|refuse] [--approval auto|ask]
             [--swaps on|off] [--swap-slippage-bps <1-9999>|none] [--max-trades-per-day <n|none>]
             [--max-gas-usd-per-tx <usd|none>]  optional cap on one EVM transaction's network fee; gas is not in the USD limits
             [--unit-cap <chain>:<token>:<per send|none>:<per 24h>|none]  repeatable: a standing cap, in the token's smallest units,
                                         for sends of a token with no price (read when SATO_AGENT_AUTHORITY=on)
             [--bridges on|off]
             [--purchases ask|auto] [--trade-warnings ask|auto]
             [--perps on|off] [--perp-markets <BTC,ETH|any>] [--perp-max-order <usd|none>] [--perp-max-day <usd|none>]
             [--perp-max-leverage <n|none>] [--perp-max-orders-per-day <n|none>]
                                         the owner's choices, all optional. Nothing here is needed before the agent can trade:
                                         with no choices it may use every chain, with no spending limit.
                                         --purchases: gift cards, Amazon orders, checkouts and links paid through buy ask
                                         the owner first unless BOTH --purchases and --approval are auto (auto is a raise).
                                         --trade-warnings: what the kit finds about a trade (a high cost, a wide slippage limit, an
                                         issuer power over a token) is shown as info, caution (from 3%) or high (from 10%). ask, the
                                         default: caution and high wait for the owner's yes. auto: the trade goes ahead, with the
                                         warnings shown and recorded (auto is a raise).
                                         --perps: each perps limit is optional; Hyperliquid's own maximum leverage always applies.
                                         Every change takes effect at once
  wallet list                            the signers this kit can use (its own wallet, or yours), which is chosen, and addresses
  wallet use <local|id> <evm|solana>     choose one, with the owner's approval (docs/wallets.md)
  wallet pair <evm|solana> | wallet unpair
                                         connect or disconnect a phone wallet over WalletConnect
  settings show | settings set --stdin  (a JSON object of name, line1, line2, city, state, postalCode, country, email)
               | settings set --ship-name <n> --ship-line1 <l> [--ship-line2 <l>] --ship-city <c> --ship-state <XX>
                              --ship-zip <z> --ship-country US --ship-email <e> | settings set --ship-clear
               | settings set --referrer <name|address|none> [--approve <code>]    (or a "referrer" key with --stdin)
                                         the shipping address for Amazon orders. It stays on this computer (mode 600) and
                                         is sent only inside an order request to Sato Hub; never logged. --stdin keeps it
                                         out of the command line.
                                         --referrer: the referral name (like sunny-otter) or the payout address (a Base or
                                         Solana address) of whoever shared this kit with the owner. A name is checked with
                                         Sato Hub before it is saved. Setting or changing it needs the owner's approval (exit 5 and a one-time code;
                                         the same command with --approve <code> saves it); "none" is free. Sato Hub pays it ${REFERRAL_SHARE_PERCENT}% of its swap fee on this agent's swaps,
                                         weekly in USDC. It does not change what the owner pays. With one set, each swap request
                                         carries it, and after a confirmed swap the kit reports the transaction to Sato Hub
                                         (once, never retried; Sato Hub keeps it private). "none" clears it
  referral create --chain ${CHAIN_ALL} [--payout <address>] [--approve <code>]
  referral set-payout <address> [--approve <code>]
  referral show | referral share-text
  referral offer --when setup|swap | referral decline
                                         share this bot: Sato Hub gives it a referral name (sunny-otter). Bots copied from the
                                         owner's share are referred by that name, and ${REFERRAL_SHARE_PERCENT}% of Sato Hub's swap fee on their swaps
                                         is paid to the payout address weekly in USDC (they pay the same fee). create signs
                                         one message with this bot's own key on that chain (no payment, no gas); the payout
                                         defaults to that wallet's address. Any other payout address (create --payout, set-payout)
                                         always stops with exit 5 and a code, whatever the approval mode: the owner checks the
                                         full address, then the same command with --approve <code> signs it. share-text prints the three texts a share carries.
                                         offer prints the one-time offer (once per setup / swap) when this bot has no name
                                         and has not said no; decline records the no. Nothing here posts or sends anything
  buy <request|link|ASIN> [--chain ${CHAIN_BUY}] [--approve <code>] [--dry-run]
                                         reads what it is given and hands it to checkout, order or pay; changes nothing itself.
                                         A link it pays (x402, a Coinbase checkout) is a purchase: price card, owner's yes
  giftcard search <words> [--country US] [--kind giftcard|esim|topup]   (shows the values on offer)
  giftcard detail <product id>           the exact values a product can be bought for
  giftcard buy <product id> --value <n> [--refill <number>] [--wait <0-240 s>] [--approve <code>] [--dry-run]
  giftcard status <invoice id>
                                         gift cards, eSIMs and top-ups from Bitrefill, paid in USDC on ${labelList(chainsWith("giftcards"))} (x402; --chain
                                         says which when the owner chose more than one; not on the other chains). The price
                                         card comes first; the code is shown once delivered, and kept in a private file.
                                         Paid but not delivered within --wait (default 240 s) exits 4: do not buy again.
                                         all four (a dry run too) sign in to Bitrefill when needed: a sign-in message, not a payment
  order --available                      whether Sato Hub has switched Amazon orders on ("on" or "off")
  order <amazon.com link|ASIN> [--chain ${CHAIN_ORDER}] [--approve <code>] [--dry-run]
  orders [order id]
                                         Amazon US, shipped to the owner's address, through Sato Hub (when Sato Hub has switched
                                         it on). Shows item, tax, shipping and total; the payment is decoded and simulated first
  checkout <solana:...|ethereum:...> [--approve <code>] [--dry-run]
  checkout --to <address> --amount <usdc> --chain ${CHAIN_BUY} [--approve <code>] [--dry-run]
                                         pay a Solana Pay request (USDC or SOL), a stablecoin payment link on an EVM chain (EIP-681), or an
                                         exact amount to a deposit address (a Stripe crypto deposit address)
  swap --chain ${CHAIN_SWAP} --from <asset> --to <asset> --amount <n|all> [--slippage-bps <n>] [--min-out <n>] [--no-referrer] [--approve <code>] [--dry-run]
                                         (--no-referrer: leave the saved referral address out of this one swap)
                                         (--min-out: refused unless the least the swap can pay out is at least this much)
                                         swap any token for any other on the same chain. By symbol: ${SWAP_MAJORS}.
                                         Any other token by its 0x address (on --chain), its mint (Solana) or a link; Sato Hub's
                                         resolver reads a link and the chain is re-read for decimals and program. A stablecoin <-> the
                                         chain's coin (ETH, SOL, BNB, POL) is checked against an independent price; a token has none, so its size is
                                         measured from the quote. --amount all sells the whole balance of a token. Slippage is picked
                                         per trade (50 bps between majors, 150 with a token; --slippage-bps overrides, up to the
                                         owner's cap when they set one). A trade with high slippage, a large price impact, a poor
                                         sell-back test or an issuer power over the token comes with a warning: it waits for the
                                         owner's yes (exit 5), or goes ahead when they chose \`policy set --trade-warnings auto\`.
  ${PRICE_USAGE}
                                         an estimate of what a swap on Base would give, from Sato Hub, before there is a wallet:
                                         it reads no wallet or settings, writes nothing, and sends the chain, the tokens and the amount,
                                         with the kit's name and version as its user agent (or the one SATO_AGENT_UA sets).
                                         Shows the source, the Sato Hub fee and how old the quote is. Nothing is signed or sent; a
                                         real swap gets a new quote. A token the kit does not know needs --from-decimals or
                                         --to-decimals (the token's page on a block explorer shows the number). No price: exit 1;
                                         an answer that is not signed by Sato Hub, is too old, or is about something else: exit 3
  bridge --chain ${CHAIN_BRIDGE_FROM} --to-chain ${CHAIN_BRIDGE_TO} --asset <USDC|ETH|address> --amount <n|all> [--receive <asset>] [--approve <code>] [--dry-run]
  bridge status [--id <ledger id|order id>]
                                         move this bot's OWN funds from one of its chains to another through deBridge (always to its
                                         own address on the other chain). From ${labelList(BRIDGE_SOURCES)}; to any chain in the policy. The
                                         asset is USDC or ETH (swap USDT or POL to USDC first); --receive picks what arrives (default: the
                                         destination's stablecoin; a coin only to the same coin unless --receive says). The order shows what
                                         leaves the wallet, the fixed fee, the exact amount that arrives and the total cost; a bridge that
                                         costs over 3% of what it moves, or delivers less than half, is flagged: it asks the owner (exit 5),
                                         or goes ahead with \`--trade-warnings auto\`. The order is checked field by field before it is signed.
                                         "Sent" is not "arrived": a solver fills the order (usually under a minute) and \`bridge status\`
                                         asks deBridge. --amount all moves the whole balance of a stablecoin. Sato Hub fee: up to 0.25%,
                                         taken from the amount sent
  token <address|mint|link> [--chain ${CHAIN_ALL}]
                                         what is at an address: name, decimals, program, price and liquidity (dated), a Solana token's
                                         authorities and extensions, and Sato Hub's token check. Read-only; spends nothing.
  send --chain ${CHAIN_SEND} --to <address> --amount <n|all> [--asset <symbol|0xToken|mint>] [--approve <code>] [--dry-run]
                                         send anything in the wallet: ${SEND_STABLE} by default, or --asset: the chain's coin
                                         (${nativeSymbols()}), a stablecoin, the wrapped coin, or ANY token by its 0x contract
                                         address (or Solana mint). Sato Hub checks the recipient first. No Sato Hub fee;
                                         network gas only. --amount all sends the whole balance of a token; of the chain's
                                         coin it keeps a reserve for gas and says how much. A token with no price counts $0
                                         against the USD limits (the output says so); the simulation shows what the recipient
                                         would receive, and a transfer that would revert is refused. On Solana the recipient's
                                         token account is created only if missing (its rent is shown)
  pay <url> [--chain ${CHAIN_PAY}] [--method POST --data <body> --header 'k: v' ...] [--max-price <usd>] [--approve <code>] [--dry-run]
                                         --max-price is the most this one payment may cost. A --dry-run of anything but GET
                                         or HEAD sends nothing, so its price is unknown; with no per-transaction limit,
                                         paying such a request needs --max-price
                                         --data-file <path|-> and --header-file <path|-> (one 'name: value' a line) read
                                         them from a file or standard input, so they are not process arguments
                                         pay for an x402 resource in USDC on this agent's chain (--chain is
                                         needed when the owner chose more than one chain; x402 runs on ${labelList(chainsWith("x402"))}). It asks the server's price
                                         first (one unpaid request); the owner approves that price and payee,
                                         and a higher price at pay time is refused. A server that does not
                                         ask for payment is not paid. Was the money moved, and did the service
                                         answer, are shown as two facts. The same request (link, method, data) is
                                         refused while an earlier payment for it is open, or settled and not delivered
  pay <the same command> --collect       ask again for an answer that was lost or failed, with the payment already
                                         signed: nothing new is signed, and it can move money once at most. Give the
                                         same link, --method, --data and --header; no new approval is asked
  pay <the same command> --give-up       the owner stops waiting for that answer, with a one-time code; after that the
                                         same request can be paid for again, as a second payment
  sell serve --price <usd> --chain ${CHAIN_PAY} (--exec "<command>" | --proxy <http://127.0.0.1:port/path> | --file <path>)
             [--to <address>] [--port <n>] [--host <ip>] [--name <text>] [--description <text>] [--max-per-day <n>]
             [--facilitator <url>] [--discoverable --public-url <https url>] [--env <NAME>]...
             [--max-unpaid-per-minute <n>]
                                         charge for a service over x402: serves 127.0.0.1 port 4021 until stopped, paid to this
                                         agent's own address unless --to. A facilitator (a third party you choose: --facilitator
                                         or SATO_AGENT_X402_FACILITATOR; there is no default) verifies each payment, then the work
                                         runs, then it settles; the result is sent only when it settled. A key for it, if it takes
                                         one as a bearer token: SATO_AGENT_X402_FACILITATOR_KEY. Receiving needs no private key.
                                         --price and --max-per-day are set once: no per-sale question. --exec runs without a shell,
                                         reads the request body on standard input and sees only PATH, LANG, a temporary HOME and
                                         what --env names. \`stop\` does not stop it: Ctrl-C does. More: docs/sell.md
  sell offer --price <usd> --chain <chain> [...]   the offer \`sell serve\` would answer with
  sell status                            sales per chain and asset (never added across chains), and what did not settle
  sell resolve <sale id>                 for a settlement that is unknown: looks on the chain for the buyer's transfer and
                                         records settled or not_settled, or says why it cannot tell. Signs and sends nothing
  register --name <name> --description <text> [--image <url>] [--service name=endpoint ...]
           [--x402-support] [--passport <sato:agt:id|none>] [--again] [--resume <agent id>] [--chain ${CHAIN_REGISTER}]
                                         register in the ERC-8004 registry on this agent's EVM chain (gas only; --chain is needed
                                         when the owner chose more than one). --passport adds a services entry to the registration
                                         file that links it to this agent's Sato Passport (satohub.ai/passport/<id>): the agent's own
                                         declaration, not checked here and not a verification. It is saved on this computer, so a
                                         later --resume keeps it; --passport none drops it. Another agent (--again) never takes
                                         the saved one: it gets a passport only from its own --passport. --resume <agent id>
                                         finishes or rewrites the file of an agent that is registered already, and registers
                                         none; add --again when it is another agent. When this computer's ledger does not
                                         show whether the saved passport is that agent's, --resume stops before it signs:
                                         --passport <saved id> includes it, --passport none leaves it out. With a passport, a
                                         registration also writes the registry tag satohub.passport (the id) and, on Base when
                                         SATO_BUILDER_CODE is set, the Base Builder Code (ERC-8021) on each transaction
  join [--name "<name>"] [--via kit|sato-bot] [--no-solana] [--again] [--approve <code>]
                                         make this agent's Sato Passport public on satohub.ai. Free. The bot signs one message with
                                         its own EVM key (the primary wallet) and its Solana key (--no-solana leaves that one off):
                                         no payment, no gas. Joining proves control of the wallet key and lists the agent publicly; it
                                         says nothing else about it. It always stops with exit 5 and a one-time code, whatever the
                                         approval mode: the owner reads the wallets and name it lists, then the same command with
                                         --approve <code> joins. It prints a claim code ONCE and never saves it, with a one-click
                                         claim link (https://satohub.ai/agents/claim#code=...): the owner opens the link, signs in on
                                         satohub.ai and presses one button to link the passport (or, signed in, enters the code).
                                         Send them only to the owner. The passport id is saved on this computer, so register links
                                         to it. A bot with a passport saved refuses to join again
                                         unless --again (the new id then replaces the saved one)
  passport status                        the saved Sato Passport id and its page on satohub.ai (no network call)
  passport issue-claim [--passport <id>] [--chain base|solana] [--approve <code>]
                                         a new claim code for the passport, signed by this bot's wallet. On a passport with one wallet
                                         it works at once and the earlier unused codes stop working; with more than one wallet it
                                         waits 72 hours before it works (the code that works now keeps working until then, and
                                         passport cancel-claim cancels the waiting one). Prints the code and its one-click claim
                                         link ONCE and never saves them. Stops with exit 5 and a code, like join
  passport pending [--passport <id>] [--chain base|solana]
                                         what is waiting to take effect on the passport, read with a signature from this bot's
                                         wallet: each wallet (the primary marked), a removal and who asked for it and who can cancel
                                         it, a change of primary wallet, a new claim code, an owner unlink, and whether this bot's
                                         wallet is under removal. A read: it changes nothing and needs no approval code
  passport keep [--wallet <address>] [--passport <id>] [--chain base|solana] [--approve <code>]
                                         cancel a REMOVAL of a wallet that is waiting to take effect (this bot's wallet, or with
                                         --wallet another one: only the primary wallet may). Who can cancel depends on who asked:
                                         the linked owner's removal only the owner cancels (on satohub.ai); the primary wallet's only
                                         the primary wallet or the owner, never the wallet being removed; another wallet's, the
                                         wallet itself, the primary or the owner. Moves no funds. Stops with exit 5 and a code.
                                         Refused while the kit is stopped, and a waiting removal keeps running out meanwhile
  passport cancel-claim [--passport <id>] [--chain base|solana] [--approve <code>]
                                         cancel the NEW claim code that is waiting to start working (a new code on a passport with
                                         two or more wallets waits 72 hours); the code that works now keeps working. Any wallet on
                                         the passport can. Stops with exit 5 and a code, like join
  passport prove [--passport <id>] [--chain base|solana] [--approve <code>]
                                         for a bot that did not join, with a passport made before joins existed that lists this
                                         bot's wallet without proof: the wallet signs to prove it (Sato Hub allows it only while
                                         the wallet is on no other passport). Stops with exit 5 and a code, like join
  passport set-wallet --agent-id <n> [--chain ${CHAIN_REGISTER}] [--dry-run] [--approve <code>]
                                         after Sato Hub hands an ERC-8004 agent to this wallet, point the agent's payment wallet back
                                         at this wallet (the registry clears it when an agent is transferred). Spends this wallet's own
                                         gas on that chain (Base unless --chain says another): it runs only when the wallet owns the
                                         agent and holds some of the chain's coin, and with approval "ask" it needs a code like register
  check "<install command>" [--cluster mainnet-beta|devnet] [--skip-check]
                                         Solana build receipts for the npm packages in an install command (read
                                         from the chain, no call to Sato Hub), then what the install does with
                                         keys and money (Sato Check). It describes; it never blocks.
  recommend "<goal>" [--chain <chain>]   a stack for a build goal, from Sato Hub
  search <query> [--category <c>] [--chain <c>] [--limit 1-50] [--offset <n>]
                                         Sato Hub data: search the listings. This and the eight commands below only read,
                                         need no wallet, and take --json
  resource <slug>                        one listing's record
  skills <query> [--limit 1-50]          agent skills, with what each one discloses
  preflight <target> [--kind skill|repo|package|mcp|address|token|x402|erc8004] [--chain <c>] [--fail-on no|caution]
                                         Sato Hub's dated evidence on one target, and what it did not read. The target is
                                         sent as typed. address and token need --chain; erc8004 is <chain>:<id>.
                                         --fail-on: exit 3 on a "no" verdict (caution: on "caution" or "no"); "unknown"
                                         means no record and never fails
  install-steps <slug>                   a listing's recorded install steps; none of them is run
  plan "<goal>" [--chain <c>]            a build plan for a goal; nothing is saved
  add "<need>" [--chain <c>]             what Sato Hub lists for a need, and the command that would add it. Changes nothing
  create "<goal>" [--dir <new folder>] [--template node-python|node|python]
                                         a starter project that only reads. Installs nothing and makes no wallet
  ext add <name> (--url <https://…> | --command </full/path> [--arg=<a> …]) [--env <NAME>] [--tools a,b | --all-listed]
                                         add an MCP server as an extension. Two approvals: the exact program or address
                                         before it is started or contacted, then the tools. [--approve <code>]
                                         [--test '<tool> <json>'] [--allow-local]. Again with --tools to select later.
                                         --command is a preview the owner enables with SATO_AGENT_EXT_LOCAL=1: the
                                         program runs with your own access to files and network, not isolated
  ext list                               the extensions added here
  ext show <id>                          what one extension was granted
  ext call <id> <tool> '<json>'          call a granted tool. Its answer is untrusted text
  ext review <id> [--approve <code>]     look again at a changed extension and grant it again
  ext enable <id> [--approve <code>]     turn one back on
  ext disable <id>                       turn one off; no approval
  ext remove <id>                        remove it and its grant; no approval
  agents <query> [--chain <c>]           registered agents
  changes [--since <YYYY-MM-DD>] [--no-save]
                                         what changed in the listings since the last run. Keeps its place in
                                         ~/.sato-agent-hub/changes.json (SATO_AGENT_HUB_STATE to move)
  find-service <query> [--chain <c>] [--max-price <usd>] [--limit 1-10]
                                         x402 services with their listed catalog price and date, and the pay command a
                                         later step would use. No service is called and nothing is paid
  ${RESEARCH_HELP}
  mcp                                    a local MCP server over standard input and output, for an MCP host to start: price,
                                         research, token, check, recommend, the Sato Hub data commands, kit_status and mcp_status.
                                         Its action tools (send, swap, bridge, pay, checkout, gift cards, perps, exchange orders,
                                         pausing a rule) act inside the owner's limits. A spend asks the owner first until they
                                         choose \`policy set --approval auto\` (purchases: --purchases auto). They are there unless
                                         the owner ran \`mcp actions off\`, or it was started with \`mcp --read-only\`. What needs the
                                         owner's yes comes back as a request for them. No tool approves anything or changes a module or a limit
  mcp actions [on|off] [--approve <code>] the action tools of \`mcp\`: on unless the owner turned them off. off works at once; on
                                         again needs the owner's approval. Without a word, it says which it is
  practice start|status|reset|stop       try the kit before funding it (docs/practice.md): a separate folder with a
                                         throwaway wallet, play money and a simulated network. Add --practice to any command
                                         to use it (or set SATO_AGENT_PRACTICE=1). Nothing is sent to a real network
  status                                 choices, spend in the last 24 h, unfinished spends, changes, recent spends
  overview [--chain <chain>]             one view: balances on your chains, limits used and left, unfinished spends,
                                         open approvals, bridges, purchases and uncollected paid requests from the ledger, and
                                         perps when enabled. It only looks: it opens no wallet file, signs and writes nothing,
                                         and asks no seller. A USD value only where the kit has a price feed, else unknown
  report [--since 24h|7d|<date>|all] [--format text|md|html|json] [--out <file>]
                                         what the agent did, balances, limits left, fees, refusals and what needs you.
                                         The html form is one file with no scripts. --out writes a new file, never over one
  chains                                 what the kit does on each chain, and why the rest is off. Reads no wallet
  fund [--chain <chain>] [--asset usdc|native] [--amount <n>] [--no-qr]
                                         where to send money to this agent: address, network, asset, payment link and a QR
                                         code of it. It buys nothing, signs nothing and calls no on-ramp
  notify status|log                      where alerts go, which events raise one, and what was delivered
  notify set webhook --url <https>       alerts as signed JSON (secret: SATO_AGENT_NOTIFY_WEBHOOK_SECRET). Adding or
  notify set telegram --chat-id <id>     changing a destination needs the owner's approval (--approve <code>). The bot
  notify set command --program <path>    token is read from SATO_AGENT_NOTIFY_TELEGRAM_TOKEN. command runs your program
    [--arg <value>]...                   with the alert as JSON on its input
  notify set floors --chain <c> [--gas <n>] [--stable <n>]   alert when a balance is under this
  notify remove <channel>                stop using a channel
  notify events [--set <a,b>|default|all|none]   which events raise an alert. Removing a channel, switching an event off
                                         and lowering or removing a floor need the owner's approval (--approve <code>)
  notify test <channel> | notify flush   send a test alert, or send what is waiting. Alerts carry no key and no code
  reconcile                              looks up what became of each unfinished spend (a run that was cut off, a dropped
                                         connection) and records what the chain proves. It reads only: it signs, sends,
                                         retries and cancels nothing. What it cannot prove it leaves as it was, which
                                         stays counted against the limits. Spends of the last 24 hours first. At most 20 s
                                         for each spend and 2 minutes in all; it keeps what it found and says how many spends
                                         it did not look at, and whether running it again helps
  sign pending                           spends waiting on an outside signer; signs and sends nothing
  sign release <id> [--approve <code>]   stop counting one of them (the owner's approval, in every mode). It does not prove
                                         the request was not signed and cancels nothing at the signer
  exchange status                       a Coinbase Advanced Trade account, preview (docs/exchange.md): what the key may do, the
                                         limits, and why an order would be refused. The key comes from the environment only
  exchange balances                      balances on the exchange account
  exchange products [--allowed]          its spot markets priced in USD or USDC
  exchange quote <product> <buy|sell>    the exchange's preview, with its fee; places nothing
      --size <n> | --quote-size <usd>    [--limit <price>] [--ioc]
  exchange order <product> <buy|sell>    a spot limit order inside your exchange limits, with no prompt. No market order, margin,
      --limit <price>                    futures, transfer or withdrawal. --size <n> | --quote-size <usd> [--ioc] [--job-id <id>]
                                         [--dry-run]. The same job id never places a second order
  exchange orders [--open]               the orders this kit placed
  exchange order-status <id>             one of them, by order id or job id
  exchange cancel <id> | --all           cancel; also while the kit is stopped
  exchange reconcile                     looks up orders that are not over and records what became of them
  exchange enable                        the owner, once, with an approval code; starts at once. Limits are optional: none when
      [--per-order <usd|none>]           not given. --products BTC-USD,ETH-USD
      [--per-day <usd|none>]
  exchange limits | disable              show or change the limits (a raise needs approval), or end new orders at once
  doctor                                 health check: kit version, any freeze, chains, last swap note, perps. No network call;
                                         reads the wallet file only for its two addresses, as status does; never prints a
                                         key; holds the ledger lock briefly; changes no record
  version | --version | -v               the kit's version. Reads no wallet, makes no folder
  history [--since 24h|7d|30d|all]       every action, one row each, with its explorer link
  proof                                  a shareable card: this agent's wallet, onchain id and every action with its tx link
  job <job-id>                           one job: its state, references and what is still open. Every spending command has a job
                                         id: give your own with --job-id <id>, and the same request under it is never sent twice
                                         (another request under it is refused). It is made for you when you give none
  jobs [--open] [--limit n]              the jobs on record, newest first
  holds | holds clear <job-id>           spends counted against the limits because their outcome is not known; clearing one
                                         takes the owner's approval, stops it counting and does not prove the spend failed.
                                         A signed x402 payment can be cleared only once it can no longer be used
  authority shadow-report                how often the spending authority (SATO_AGENT_AUTHORITY=shadow) and today's limits agreed
  auto add <recurring|when|limit|stop|rebalance> ... [--name <n>] [--dry-run]
                                         a rule the owner approves once; it then runs kit commands on a schedule or a
                                         condition, inside the wallet's limits, with no further approval (docs/automation.md)
  auto list | show <id> | runs [<id>] | next
                                         the rules, one rule, what ran, and what runs next. They only look
  auto pause <id> | remove <id|all>      no approval
  auto resume <id> | set <id|all> ...    the owner's approval (a narrower cap needs none); a change applies at once. A rule has only
                                         the caps the owner gives it, and \`none\` takes one off. \`set all\` changes every rule the
                                         flag fits, and --max-rules <n|none> how many rules there may be
  auto run-due [--dry-run]               runs what is due and ends (safe to call from cron)
  auto daemon [--every <time>]           keeps running what is due until it is ended; one per folder. It looks once a minute, or as
                                         often as the fastest rule or --every asks
${PERPS_HELP}

--dry-run works only on send, pay, swap, bridge, buy, checkout, order, giftcard buy, perps open, perps close, passport set-wallet, exchange order, auto add and auto run-due: it runs every check (and, for send, swap, order and checkout, the simulation; for pay, the quoted price) without signing a payment or spending. For perps open and close it reads Hyperliquid and shows the order it would send; it does not ask Sato Hub for the plan. perps close-all, enable and revoke refuse the flag (exit 2), as does every other command that signs, spends, saves or registers something. Read-only commands ignore it, and so do two that can write a little with or without it: giftcard search, detail and status (sign in to Bitrefill when needed) and bridge status (updates its own ledger row). A command that acts also refuses a word it does not know (exit 2): it may be a mistyped --dry-run. A dry run asks the other side for a real quote: a swap or bridge quote is recorded by Sato Hub; an order dry run sends the shipping address to Sato Hub and creates a Crossmint quote. giftcard buy --dry-run signs in to Bitrefill (a sign-in message, not a payment) and creates an unpaid invoice; it pays and signs no payment.

Add --json for machine-readable output. Files: ${home()} (SATO_AGENT_HOME to move).
Exit codes: 3 refused (what was asked for was not signed; a swap or a bridge may have signed its token approval first: the message
says what became of it) · 4 signed but not confirmed (do NOT retry) · 5 needs the owner's approval (nothing spent).
The kit does not send the key anywhere; only \`backup --reveal\` prints it and \`backup --to\` writes it to a file. The limits stop mistakes, bad quotes and oversized
trades; they do not stop someone who takes full control of this computer. Fund the wallet like a spending account.`;
