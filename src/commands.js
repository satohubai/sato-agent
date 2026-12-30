// Every command an agent can run, in one table. The CLI reads it to name the command in `--json` output, to say what the agent may do
// next, and to stop a dry run or a leftover word a command does not know (src/dry-run.js); `help --json` prints it.
// test/json-mode.test.js and test/dry-run.test.js walk it, and fail when bin/sato-agent.js has a command that is not here.
//
// kind   read      spends nothing: it can simply be run again. One can still write a row (see `writes`), and the gift card reads sign
//                  in to Bitrefill when there is no valid session
//        local     changes only this agent's own files
//        spend     can sign something that leaves this computer: after an error, look before doing anything else
//        owner     carries out a choice only the owner makes (limits, ending a stop, repairing a folder)
//        recovery  the wallet's keys: never part of machine-readable output
// dry    what `--dry-run` does. Up to v0.6.7 every command accepted the flag, and `perps open --dry-run` placed a real order.
//        honoured  the command stops before it signs a payment, spends, or saves anything as done (test/dry-run.test.js names the
//                  tests that hold it to that). Write it only after reading the command's code up to the point where it signs
//        same      it does the same with or without the flag and spends nothing; refusing would only break an agent that adds the
//                  flag by habit. `passport pending` is not one: it reads, but it signs its request with the wallet
//        refused   there is no dry run. A row without a value refuses too, and a test fails until it has one
// words  how many words the command reads after its name; one more stops it, because it may be a mistyped --dry-run ("—dry-run",
//        "dry run"). null: any number, for a search or a read where a leftover word changes nothing, and for `research`, which stops
//        at a leftover word itself, without repeating it: it could be a word of a recovery phrase (src/research/index.js)
// forms  a flag that makes the command another one, with its own `dry` and `words`. `looks: true`: that form signs, reserves and saves
//        nothing, so it also runs while the kit is stopped. Write it only after reading the form's code to its end
// exits  the exit codes the command can end with
// verify the read-only command that shows what happened when the outcome is unknown (none: tell the owner)
// unread in its place when this agent's ledger cannot be read, for a `verify` that reads it (READS_LEDGER, below). Write one only when it
//        works without the ledger; with none, the agent is told to stop and tell the owner
// saved in its place, a command that shows only what this computer saved: it cannot settle a lost answer
// look   how to use `verify`, for a command that needs its own words
// writes what a read can still write

export const HISTORY = ["history", "--since", "24h"];
const SPEND_EXITS = [0, 1, 2, 3, 4, 5];
/** What a repeated close can and cannot do (also in src/errors.js, for a close that is not confirmed). */
export const CLOSE_AGAIN = "It is reduce-only, so it cannot open or flip a position, but it closes whatever is open by then: not if the position was opened again on purpose.";
const CLOSE = `Look at the positions first. If a position is still open, the close may be run again. ${CLOSE_AGAIN}`;
const ENABLE = "This command only looks: it reads the fee approval from Hyperliquid and shows the trading key only as saved here. Tell the owner what it shows. `perps enable` reads Hyperliquid before it signs and asks the owner again for a step that is missing; run it only when the owner says so.";
const SETUP = "This command only looks: it reads the fee approval from Hyperliquid and shows the limits and the trading key as saved here. Tell the owner what it shows. `perps setup` resumes: it does not write a limit already asked for, reads Hyperliquid before it signs and asks the owner again only for a step that is missing; run it only when the owner says so.";

export const COMMANDS = Object.freeze([
  { name: "init", kind: "local", dry: "refused", words: 0, forms: { import: { dry: "refused", words: 0 } }, exits: [0, 1, 2, 3], summary: "create this agent's wallet, or show the one that is here" },
  { name: "backup", kind: "recovery", dry: "same", words: null, forms: { reveal: { dry: "refused", words: 0 }, to: { dry: "refused", words: 0 } }, exits: [0, 1, 2, 3], summary: "explains the backup; `--to <file>` writes it to a file and prints no key; `--reveal` prints the keys only at the owner's terminal" },
  { name: "restore", kind: "recovery", dry: "refused", words: 0, exits: [0, 1, 2, 3], summary: "put a wallet back from the owner's backup, read from a file (`--from`) or standard input" },
  { name: "keys migrate", kind: "recovery", dry: "refused", words: 0, exits: [0, 1, 2, 3], summary: "move this wallet's private keys to the operating system's keychain or back to the wallet file" },
  { name: "repair", kind: "owner", dry: "refused", words: 0, exits: [0, 1, 2, 3], summary: "rebuild a frozen folder's seal; only when the owner asks" },
  { name: "unpause", kind: "owner", dry: "refused", words: 0, exits: [0, 1, 2, 3, 5], verify: ["status"], summary: "from older versions: nothing is paused any more, so it has nothing to do and says so" },
  { name: "stop", kind: "local", dry: "refused", words: 0, exits: [0, 1, 2], verify: ["status"], summary: "end every new spend from this folder at once; needs no approval and no network" },
  { name: "resume", kind: "owner", dry: "refused", words: 0, exits: [0, 1, 2, 3, 5], verify: ["status"], summary: "end a stop, with the owner's approval" },
  // Practice mode (docs/practice.md). These act on the practice folder only; `--practice` on any other command uses it.
  { name: "practice start", kind: "local", dry: "refused", words: 0, exits: [0, 1, 2, 3], verify: ["practice", "status"], summary: "make a practice folder: a throwaway wallet, play money and a simulated network" },
  { name: "practice status", kind: "read", dry: "same", words: 0, bare: true, exits: [0, 1, 2, 3], summary: "the practice folder's addresses, play balances and limits" },
  { name: "practice reset", kind: "local", dry: "refused", words: 0, exits: [0, 1, 2, 3], verify: ["practice", "status"], summary: "start the practice folder over" },
  { name: "practice stop", kind: "local", dry: "refused", words: 0, exits: [0, 1, 2, 3], verify: ["practice", "status"], summary: "remove the practice folder; the real folder is not touched" },
  { name: "address", kind: "read", dry: "same", words: null, exits: [0, 1, 2, 3], summary: "the wallet's addresses on the owner's chains" },
  { name: "balance", kind: "read", dry: "same", words: null, exits: [0, 1, 2, 3], summary: "balances on the owner's chains" },
  { name: "policy show", kind: "read", dry: "same", words: null, bare: true, exits: [0, 1, 2, 3], summary: "the owner's choices and limits" },
  { name: "policy set", kind: "owner", dry: "refused", words: 0, exits: [0, 1, 2, 3], summary: "save the owner's choices, all optional; they take effect at once" },
  { name: "policy cancel", kind: "local", dry: "refused", words: 0, exits: [0, 1, 2, 3], summary: "from older versions: no change waits any more, so it has nothing to do and says so" },
  { name: "send", kind: "spend", dry: "honoured", words: 0, exits: SPEND_EXITS, verify: HISTORY, summary: "send an asset from the wallet" },
  { name: "pay", kind: "spend", dry: "honoured", words: 1, exits: SPEND_EXITS, verify: HISTORY, summary: "pay for an x402 resource in USDC" },
  { name: "sell resolve", kind: "local", dry: "refused", words: 1, exits: [0, 1, 2, 3], verify: ["sell", "status"], summary: "look on the chain for the payment of a sale whose settlement is unknown, and record what it shows; signs and sends nothing" },
  { name: "sell serve",kind: "local", dry: "refused", words: 0, exits: [0, 1, 2, 3], verify: ["sell", "status"], summary: "serve a paid x402 endpoint on this computer and record each sale; receiving signs nothing" },
  { name: "sell offer", kind: "read", dry: "same", words: 0, exits: [0, 1, 2, 3], summary: "the offer `sell serve` would answer an unpaid request with" },
  { name: "sell status", kind: "read", dry: "same", words: 0, exits: [0, 1, 2, 3], summary: "what was sold, per chain and asset, and what did not settle" },
  { name: "swap", kind: "spend", dry: "honoured", words: 0, exits: SPEND_EXITS, verify: HISTORY, summary: "swap one token for another" },
  { name: "bridge", kind: "spend", dry: "honoured", words: 0, exits: SPEND_EXITS, verify: ["bridge", "status"], summary: "move funds between the owner's chains" },
  { name: "bridge status", kind: "read", dry: "same", words: 0, exits: [0, 1, 2, 3], writes: "it can update the bridge's own row in the ledger", summary: "where each bridge is; it can update the bridge's own row in the ledger" },
  { name: "price", kind: "read", dry: "same", words: 0, exits: [0, 1, 2, 3], summary: "one price estimate; needs no wallet and signs nothing" },
  { name: "token", kind: "read", dry: "same", words: 1, exits: [0, 1, 2, 3], summary: "what the chain and Sato Hub say about a token" },
  { name: "register", kind: "spend", dry: "refused", words: 0, exits: SPEND_EXITS, verify: HISTORY, summary: "register in the ERC-8004 registry (gas only)" },
  { name: "join", kind: "spend", dry: "refused", words: 0, exits: SPEND_EXITS, saved: ["passport", "status"], summary: "make this agent's Sato Passport public (a signed message, no gas)" },
  { name: "passport status", kind: "read", dry: "same", words: 0, exits: [0, 1, 2, 3], summary: "the saved passport id" },
  { name: "passport pending", kind: "read", dry: "refused", words: 0, exits: [0, 1, 2, 3], summary: "what is waiting to take effect on the passport" },
  { name: "passport keep", kind: "spend", dry: "refused", words: 0, exits: SPEND_EXITS, verify: ["passport", "pending"], summary: "cancel a wallet removal that is waiting" },
  { name: "passport cancel-claim", kind: "spend", dry: "refused", words: 0, exits: SPEND_EXITS, verify: ["passport", "pending"], summary: "cancel a new claim code that is waiting" },
  { name: "passport issue-claim", kind: "spend", dry: "refused", words: 0, exits: SPEND_EXITS, verify: ["passport", "pending"], summary: "ask for a new claim code" },
  { name: "passport prove", kind: "spend", dry: "refused", words: 0, exits: SPEND_EXITS, verify: ["passport", "pending"], summary: "prove this wallet on a passport that lists it" },
  { name: "passport set-wallet", kind: "spend", dry: "honoured", words: 0, exits: SPEND_EXITS, verify: HISTORY, summary: "point an ERC-8004 agent's payment wallet at this wallet (gas only)" },
  { name: "wallet list", kind: "read", dry: "same", words: 0, exits: [0, 1, 2, 3], summary: "the signers this kit can use, which one is chosen, and their addresses" },
  { name: "wallet use", kind: "owner", dry: "refused", words: 2, exits: [0, 1, 2, 3, 5], verify: ["wallet", "list"], summary: "choose which signer signs for EVM or Solana, with the owner's approval" },
  { name: "wallet pair", kind: "local", dry: "refused", words: 1, exits: [0, 1, 2, 3], verify: ["wallet", "list"], summary: "pair a phone wallet over WalletConnect; the owner approves it on the device" },
  { name: "wallet unpair", kind: "local", dry: "refused", words: 0, exits: [0, 1, 2, 3], verify: ["wallet", "list"], summary: "end the WalletConnect session" },
  { name: "check", kind: "read", dry: "same", words: null, exits: [0, 1, 2, 3], summary: "build receipts and Sato Check's evidence for an install command" },
  { name: "recommend", kind: "read", dry: "same", words: null, exits: [0, 1, 2, 3], summary: "a stack for a build goal" },
  { name: "search", kind: "read", dry: "same", words: null, exits: [0, 1, 2], summary: "search Sato Hub's listings; needs no wallet" },
  { name: "resource", kind: "read", dry: "same", words: 1, exits: [0, 1, 2], summary: "one listing's record; needs no wallet" },
  { name: "skills", kind: "read", dry: "same", words: null, exits: [0, 1, 2], summary: "search agent skills and what they disclose; needs no wallet" },
  { name: "preflight", kind: "read", dry: "same", words: 1, exits: [0, 1, 2, 3], summary: "Sato Hub's dated evidence on one target, with what it did not read; needs no wallet" },
  { name: "install-steps", kind: "read", dry: "same", words: 1, exits: [0, 1, 2], summary: "a listing's recorded install steps; runs none of them" },
  { name: "plan", kind: "read", dry: "same", words: null, exits: [0, 1, 2], summary: "Sato Hub's build plan for a goal; saves nothing" },
  { name: "agents", kind: "read", dry: "same", words: null, exits: [0, 1, 2], summary: "search registered agents; needs no wallet" },
  { name: "changes", kind: "read", dry: "same", words: 0, exits: [0, 1, 2], writes: "it saves the place it got to in its own small file, outside the wallet's folder", summary: "what changed in Sato Hub's listings since the last run; keeps its place in its own file" },
  { name: "find-service", kind: "read", dry: "same", words: null, exits: [0, 1, 2], summary: "x402 services with their listed prices; calls and pays none" },
  { name: "add", kind: "read", dry: "same", words: null, exits: [0, 1, 2], summary: "what Sato Hub lists for a need, and the command that would add it; changes nothing" },
  { name: "create", kind: "local", dry: "refused", words: 1, exits: [0, 1, 2], summary: "write a starter project that only reads, in a new or empty folder" },
  { name: "ext add", kind: "owner", dry: "refused", words: 1, exits: [0, 1, 2, 3, 5], verify: ["ext", "list"], summary: "approve an exact MCP server (program or address), then approve the tools that may be called" },
  { name: "ext list", kind: "read", dry: "same", words: 0, exits: [0, 1, 2], summary: "the extensions added here" },
  { name: "ext show", kind: "read", dry: "same", words: 1, exits: [0, 1, 2], summary: "what one extension was granted" },
  { name: "ext call", kind: "read", dry: "refused", words: 3, exits: [0, 1, 2, 3], summary: "call one granted tool; its answer is untrusted text" },
  { name: "ext review", kind: "owner", dry: "refused", words: 1, exits: [0, 1, 2, 3, 5], verify: ["ext", "list"], summary: "look at a changed extension again and, with the owner's approval, grant it" },
  { name: "ext enable", kind: "owner", dry: "refused", words: 1, exits: [0, 1, 2, 3, 5], verify: ["ext", "list"], summary: "turn an extension back on, with the owner's approval" },
  { name: "ext disable", kind: "local", dry: "refused", words: 1, exits: [0, 1, 2], verify: ["ext", "list"], summary: "turn an extension off; needs no approval" },
  { name: "ext remove", kind: "local", dry: "refused", words: 1, exits: [0, 1, 2], verify: ["ext", "list"], summary: "remove an extension and its grant; needs no approval" },
  { name: "research market", kind: "read", dry: "same", words: null, exits: [0, 1, 2, 3], summary: "agent-token listings and the ERC-8004 count, each with its gaps; needs no wallet" },
  { name: "research token", kind: "read", dry: "same", words: null, exits: [0, 1, 2, 3], summary: "one token's market listing, dated; needs no wallet" },
  { name: "research economy", kind: "read", dry: "same", words: null, exits: [0, 1, 2, 3], summary: "agent venues by chain and stage; needs no wallet" },
  { name: "research trend", kind: "read", dry: "same", words: null, exits: [0, 1, 2, 3], summary: "one series over time: one venue, chain and stage; needs no wallet" },
  { name: "research chain", kind: "read", dry: "same", words: null, exits: [0, 1, 2, 3], summary: "dated facts about one chain; needs no wallet" },
  { name: "research contracts", kind: "read", dry: "same", words: null, exits: [0, 1, 2, 3], summary: "contract addresses on one chain, with their source; needs no wallet" },
  { name: "research number", kind: "read", dry: "same", words: null, exits: [0, 1, 2, 3], summary: "one figure Sato Hub has published, and how it is measured; needs no wallet" },
  { name: "research compare", kind: "read", dry: "same", words: null, exits: [0, 1, 2, 3], summary: "one stage on two chains, refused when they are not like for like; needs no wallet" },
  { name: "mcp", kind: "read", dry: "refused", words: 0, exits: [0, 1, 2], summary: "a local MCP server: it looks things up, and has action tools unless the owner turned them off; an MCP host starts it" },
  { name: "mcp actions", kind: "owner", dry: "refused", words: 1, exits: [0, 1, 2, 3, 5], verify: ["mcp", "actions"], summary: "show the MCP server's action tools (on by default), turn them off, or on again with the owner's approval; both take effect at once" },
  { name: "history", kind: "read", dry: "same", words: null, exits: [0, 1, 2, 3], summary: "every action, with its explorer link" },
  { name: "proof", kind: "read", dry: "same", words: null, exits: [0, 1, 2, 3], summary: "a shareable card of confirmed actions" },
  { name: "status", kind: "read", dry: "same", words: null, exits: [0, 1, 2, 3], summary: "choices, spend in the last 24 hours, unfinished spends, any freeze, recent spends" },
  { name: "overview", kind: "read", dry: "same", words: null, exits: [0, 1, 2, 3], summary: "one view of balances, limits, unfinished spends, open commitments and perps" },
  { name: "report",kind: "read", dry: "same", words: 0, exits: [0, 1, 2, 3], writes: "with --out it writes the report to the new file you name", summary: "what the agent did, what is left of the limits, fees and what needs you" },
  { name: "chains", kind: "read", dry: "same", words: 0, exits: [0, 1, 2, 3], summary: "what the kit does on each chain and why the rest is off; reads no wallet" },
  { name: "fund", kind: "read", dry: "same", words: 0, exits: [0, 1, 2, 3], summary: "where to send money to this agent: address, network, asset, link and QR code; buys nothing" },
  { name: "notify status", kind: "read", dry: "same", words: 0, exits: [0, 1, 2, 3], summary: "where alerts go and which ones" },
  { name: "notify log", kind: "read", dry: "same", words: 0, exits: [0, 1, 2, 3], summary: "the last alerts and whether they were delivered" },
  { name: "notify set", kind: "owner", dry: "refused", words: 1, exits: [0, 1, 2, 3, 5], verify: ["notify", "status"], summary: "add or change an alert channel, or set low balance floors; lowering one needs approval" },
  { name: "notify remove", kind: "owner", dry: "refused", words: 1, exits: [0, 1, 2, 3, 5], verify: ["notify", "status"], summary: "stop using an alert channel, with the owner's approval" },
  { name: "notify events", kind: "owner", dry: "refused", words: 0, exits: [0, 1, 2, 3, 5], verify: ["notify", "status"], summary: "show or choose which events raise an alert; switching one off needs the owner's approval" },
  { name: "notify test", kind: "local", dry: "refused", words: 1, exits: [0, 1, 2, 3], verify: ["notify", "status"], summary: "send one test alert" },
  { name: "notify flush", kind: "local", dry: "refused", words: 0, exits: [0, 1, 2, 3], verify: ["notify", "log"], summary: "send the alerts that are waiting and check balance floors; spends nothing" },
  { name: "job", kind: "read", dry: "same", words: 1, exits: [0, 1, 2, 3], summary: "one job: its state, terms, references and what is still open" },
  { name: "jobs", kind: "read", dry: "same", words: 0, exits: [0, 1, 2, 3], summary: "the jobs on record, newest first (--open, --limit)" },
  { name: "holds", kind: "read", dry: "same", words: 0, exits: [0, 1, 2, 3], summary: "spends counted against the limits because their outcome is not known, and what resolves each" },
  { name: "holds clear", kind: "owner", dry: "refused", words: 1, exits: [0, 1, 2, 3, 5], verify: ["holds"], summary: "stop counting one held spend, with the owner's approval; it proves nothing about the spend" },
  { name: "authority shadow-report", kind: "read", dry: "same", words: 0, exits: [0, 1, 2, 3], writes: "it can cut the shadow log down to its size cap", summary: "how often the spending authority and today's limits agreed" },
  { name: "sign pending", kind: "read", dry: "same", words: null, exits: [0, 1, 2, 3], summary: "spends waiting on an outside signer; signs and sends nothing" },
  { name: "sign release", kind: "owner", dry: "refused", words: 1, exits: [0, 1, 2, 3, 5], verify: ["sign", "pending"], summary: "stop counting one spend stuck at an outside signer, with the owner's approval; it does not prove it was not signed" },
  { name: "reconcile", kind: "local", dry: "refused", words: 0, exits: [0, 1, 2, 3], verify: ["status"], summary: "look up what became of unfinished spends and record it; signs and sends nothing" },
  { name: "auto add", kind: "owner", dry: "honoured", words: 1, exits: [0, 1, 2, 3, 5], verify: ["auto", "list"], summary: "create a rule that runs a command on a schedule or a condition, with the owner's approval" },
  { name: "auto list", kind: "read", dry: "same", words: null, bare: true, exits: [0, 1, 2, 3], summary: "the automation rules and how each stands" },
  { name: "auto show", kind: "read", dry: "same", words: null, exits: [0, 1, 2, 3], summary: "one rule, its caps and its last runs" },
  { name: "auto next", kind: "read", dry: "same", words: null, exits: [0, 1, 2, 3], summary: "what will run when" },
  { name: "auto runs", kind: "read", dry: "same", words: null, exits: [0, 1, 2, 3], summary: "what the rules have run, missed or been refused" },
  { name: "auto pause", kind: "local", dry: "refused", words: 1, exits: [0, 1, 2, 3], verify: ["auto", "list"], summary: "stop a rule from running until it is resumed; needs no approval" },
  { name: "auto resume", kind: "owner", dry: "refused", words: 1, exits: [0, 1, 2, 3, 5], verify: ["auto", "list"], summary: "let a paused or switched-off rule run again, with the owner's approval" },
  { name: "auto set", kind: "owner", dry: "refused", words: 1, exits: [0, 1, 2, 3, 5], verify: ["auto", "list"], summary: "change or remove the caps of one rule, or of all of them; anything that lets a rule do more needs approval" },
  { name: "auto remove", kind: "local", dry: "refused", words: 1, exits: [0, 1, 2, 3], verify: ["auto", "list"], summary: "remove a rule, or all of them; needs no approval" },
  { name: "auto run-due", kind: "local", dry: "honoured", words: 0, exits: [0, 1, 2, 3], verify: ["auto", "runs"], summary: "run the rules that are due, once, and exit" },
  { name: "auto daemon", kind: "local", dry: "refused", words: 0, exits: [0, 1, 2, 3], verify: ["auto", "runs"], summary: "keep running what is due until it is stopped; looks once a minute, or more often when a rule or --every asks" },
  { name: "settings show", kind: "read", dry: "same", words: null, bare: true, exits: [0, 1, 2, 3], summary: "the shipping address, referral address and passport id saved here" },
  { name: "settings set", kind: "local", dry: "refused", words: 0, exits: [0, 1, 2, 3, 5], verify: ["settings", "show"], summary: "save a shipping address or a referral address" },
  { name: "referral create", kind: "spend", dry: "refused", words: 0, exits: SPEND_EXITS, saved: ["referral", "show"], summary: "make this agent's own referral name (a signed message)" },
  { name: "referral set-payout", kind: "spend", dry: "refused", words: 1, exits: SPEND_EXITS, saved: ["referral", "show"], summary: "change where referral payouts go (a signed message)" },
  { name: "referral show", kind: "read", dry: "same", words: 0, exits: [0, 1, 2, 3], summary: "the referral names saved here" },
  { name: "referral share-text", kind: "read", dry: "same", words: 0, exits: [0, 1, 2, 3], summary: "text the owner can share" },
  { name: "referral offer", kind: "local", dry: "refused", words: 0, exits: [0, 1, 2, 3], summary: "the one-time offer to share this agent, if it is due" },
  { name: "referral decline", kind: "local", dry: "refused", words: 0, exits: [0, 1, 2, 3], summary: "note that the owner does not want that offer" },
  { name: "buy", kind: "spend", dry: "honoured", words: 1, exits: SPEND_EXITS, verify: HISTORY, summary: "read a payment link, a product or an x402 link and hand it to the right command" },
  { name: "checkout", kind: "spend", dry: "honoured", words: 1, exits: SPEND_EXITS, verify: HISTORY, summary: "pay a payment link or an exact amount to a deposit address" },
  { name: "giftcard search", kind: "read", dry: "same", words: null, exits: [0, 1, 2, 3], summary: "search gift cards" },
  { name: "giftcard detail", kind: "read", dry: "same", words: 1, exits: [0, 1, 2, 3], summary: "one gift card's values" },
  { name: "giftcard buy", kind: "spend", dry: "honoured", words: 1, exits: SPEND_EXITS, verify: HISTORY, summary: "buy a gift card in USDC" },
  { name: "giftcard status", kind: "read", dry: "same", words: 1, exits: [0, 1, 2, 3], summary: "a gift card's delivery, by invoice id" },
  { name: "order", kind: "spend", dry: "honoured", words: 1, forms: { available: { dry: "same", words: 0, looks: true } }, exits: SPEND_EXITS, verify: ["orders"], summary: "order an Amazon product in USDC" },
  { name: "orders", kind: "read", dry: "same", words: 1, exits: [0, 1, 2, 3], summary: "the orders placed here" },
  { name: "perps setup", kind: "spend", dry: "refused", words: 0, exits: SPEND_EXITS, verify: ["perps", "status"], look: SETUP, summary: "turn Hyperliquid perps on with any limits the owner names: the same steps as perps enable" },
  { name: "perps enable", kind: "spend", dry: "refused", words: 0, exits: SPEND_EXITS, verify: ["perps", "status"], look: ENABLE, summary: "turn Hyperliquid perps on: the fee approval, then the trading key (no limits are needed)" },
  { name: "perps status", kind: "read", dry: "same", words: 0, exits: [0, 1, 2, 3], summary: "whether perps are ready, step by step" },
  { name: "perps revoke", kind: "spend", dry: "refused", words: 0, exits: SPEND_EXITS, verify: ["perps", "status"], summary: "take the trading key and the fee approval back" },
  { name: "perps open", kind: "spend", dry: "honoured",words: 0, exits: SPEND_EXITS, verify: ["perps", "orders"], unread: ["perps", "positions"], summary: "open a perp position" },
  { name: "perps close", kind: "spend", dry: "honoured",words: 0, exits: SPEND_EXITS, verify: ["perps", "positions"], look: CLOSE, summary: "close one market's position (reduce-only)" },
  { name: "perps close-all", kind: "spend", dry: "refused", words: 0, exits: SPEND_EXITS, verify: ["perps", "positions"], look: CLOSE, summary: "close every position (reduce-only)" },
  { name: "perps orders", kind: "read", dry: "same", words: 0, exits: [0, 1, 2, 3], summary: "open orders, and orders whose outcome was unknown" },
  { name: "perps positions", kind: "read", dry: "same", words: 0, exits: [0, 1, 2, 3], summary: "open positions" },
  { name: "exchange status", kind: "read", dry: "same", words: 0, exits: [0, 1, 2], summary: "the exchange account: what the key may do, the limits, and why an order would be refused" },
  { name: "exchange balances", kind: "read", dry: "same", words: 0, exits: [0, 1, 2], summary: "balances on the exchange account" },
  { name: "exchange products", kind: "read", dry: "same", words: 0, exits: [0, 1, 2], summary: "the exchange's spot markets priced in dollars" },
  { name: "exchange quote", kind: "read", dry: "same", words: 2, exits: [0, 1, 2, 3], summary: "the exchange's preview of an order, with its fee; places nothing" },
  { name: "exchange order", kind: "spend", dry: "honoured", words: 2, exits: SPEND_EXITS, verify: ["exchange", "orders"], summary: "place a spot limit order on the exchange, inside the owner's exchange limits" },
  { name: "exchange orders", kind: "read", dry: "same", words: 0, exits: [0, 1, 2], summary: "the exchange orders this kit placed" },
  { name: "exchange order-status", kind: "read", dry: "same", words: 1, exits: [0, 1, 2], summary: "one exchange order" },
  { name: "exchange cancel", kind: "spend", dry: "refused", words: 1, exits: SPEND_EXITS, verify: ["exchange", "orders"], summary: "cancel an exchange order, or with --all every open one; also while stopped" },
  { name: "exchange reconcile", kind: "local", dry: "refused", words: 0, exits: [0, 1, 2, 3], verify: ["exchange", "orders"], summary: "look up exchange orders that are not over and record what became of them; places nothing" },
  { name: "exchange enable", kind: "owner", dry: "refused", words: 0, exits: [0, 1, 2, 3, 5], verify: ["exchange", "status"], summary: "let this agent place exchange orders, with the owner's approval; limits are optional" },
  { name: "exchange limits", kind: "owner", dry: "refused", words: 0, exits: [0, 1, 2, 3, 5], verify: ["exchange", "status"], summary: "show or change the exchange limits; a raise needs approval" },
  { name: "exchange disable", kind: "local", dry: "refused", words: 0, exits: [0, 1, 2], verify: ["exchange", "status"], summary: "end new exchange orders at once" },
  { name: "doctor", kind: "read", dry: "same", words: null, exits: [0, 1, 2, 3], summary: "health check, no network call" },
  { name: "version", kind: "read", dry: "same", words: 0, exits: [0, 2], summary: "the kit's version; also --version and -v" },
  { name: "help", kind: "read", dry: "same", words: null, exits: [0, 2], summary: "this list" },
]);

/**
 * The table's entry for what was typed: the two-word command, the one-word one, or the form a bare word stands for (`policy` is
 * `policy show`). null when there is none; `init --import` is a restore, so it is read as one.
 */
export function findCommand(words, { restore = false } = {}) {
  const [first = "help", second] = words;
  if (first === "init" && restore) return COMMANDS.find((c) => c.name === "restore");
  return (
    (second !== undefined ? COMMANDS.find((c) => c.name === `${first} ${second}`) : undefined) ??
    COMMANDS.find((c) => c.name === first) ??
    (second === undefined ? COMMANDS.find((c) => c.bare && c.name.startsWith(`${first} `)) : undefined) ??
    null
  );
}

/**
 * How the command line as typed handles a dry run and extra words: `{ name, dry, words, read }`, where `read` is how many of the typed
 * words are its name. null for a command nobody listed.
 */
export function commandForm(words = [], flags = {}) {
  const row = findCommand(words);
  return row && formOf(row, words, flags);
}

/** The same for one row. What a row does not say is read as the strict answer: no dry run, no extra word. */
export function formOf(row, typed, flags = {}) {
  const [flag, form] = Object.entries(row.forms ?? {}).find(([f]) => flags[f]) ?? [];
  const { dry = "refused", words = 0 } = form ?? row;
  return { name: form ? `${row.name} --${flag}` : row.name, dry, words, read: typed.length > 1 && row.name.includes(" ") ? 2 : 1 };
}

/**
 * Is this run a dry run? Only when the flag was given AND the command honours it: a command that ignored the flag and acted for real
 * must never have its failures told as those of a dry run.
 */
export const isDryRun = (command, asked) => Boolean(asked) && command?.dry === "honoured";

/** What still runs while the owner's stop is on, although it signs: each only closes a position or takes something back. */
export const RUNS_WHILE_STOPPED = Object.freeze(["perps close", "perps close-all", "perps revoke", "passport cancel-claim", "exchange cancel"]);

/**
 * Is this command refused at its start while the kit is stopped (src/stop.js)? Everything that can sign, and `passport pending`, a read
 * that signs its request. A gift card lookup is not: only a new sign-in to Bitrefill is refused, where it would be signed. Nor is a form
 * that only looks (`order --available`): `flags` are the ones that were typed.
 */
export function refusesWhileStopped(command, flags = {}) {
  if (Object.entries(command?.forms ?? {}).some(([flag, form]) => form.looks === true && flags[flag] === true)) return false;
  return (command?.kind === "spend" || command?.name === "passport pending") && !RUNS_WHILE_STOPPED.includes(command.name);
}

/** The commands named as a look that need this agent's ledger, and so show nothing when it cannot be read (test/dry-run.test.js runs each). */
export const READS_LEDGER = Object.freeze(["history", "status", "bridge status", "orders", "perps orders", "passport pending", "holds", "sign pending", "mcp actions"]);
/** Said in place of a look when none works without the ledger. */
export const LEDGER_GONE = "This agent's ledger cannot be read, so no command here can show what happened. Stop and tell the owner.";

/**
 * The look to name, `args` being the one that belongs there: itself, or with a ledger that cannot be read (`unread`) and a look that
 * needs it, what `command` has in its place. null: there is none.
 */
export function lookAt(args, command = null, unread = false) {
  if (!args || !unread || !READS_LEDGER.includes(findCommand(args.filter((a) => !a.startsWith("-")))?.name)) return args ?? null;
  return command?.unread ?? null;
}

/** What a command named as the next step does to anything, as a sentence about "This command" or "That command". */
export function onlyLooks(args, which = "This") {
  const writes = findCommand((args ?? []).filter((a) => !a.startsWith("-")))?.writes;
  return writes ? `${which} command signs and sends nothing, but ${writes}.` : `${which} command only looks.`;
}
