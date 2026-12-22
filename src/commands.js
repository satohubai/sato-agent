// Every command an agent can run, in one table. The CLI reads it to name the command in `--json` output and to say what the agent
// may do next; `help --json` prints it; test/json-mode.test.js walks it, and fails when bin/sato-agent.js has a command that is not here.
//
// kind   read      changes nothing, spends nothing: it can simply be run again
//        local     changes only this agent's own files
//        spend     can sign something that leaves this computer: after an error, look before doing anything else
//        owner     carries out a choice only the owner makes (limits, ending a pause, repairing a folder)
//        recovery  the wallet's keys: never part of machine-readable output
// exits  the exit codes the command can end with
// verify the read-only command that shows what happened when the outcome is unknown (none: tell the owner)
// saved  in its place, a command that shows only what this computer saved: it cannot settle a lost answer
// look   how to use `verify`, for a command that needs its own words

export const HISTORY = ["history", "--since", "24h"];
const SPEND_EXITS = [0, 1, 2, 3, 4, 5];
const CLOSE = "Look at the positions first. If a position is still open, the close may be run again: it is reduce-only, so it cannot open or flip a position.";
const ENABLE = "This command only looks: it reads the fee approval from Hyperliquid and shows the trading key only as saved here. Tell the owner what it shows. `perps enable` reads Hyperliquid before it signs and asks the owner again for a step that is missing; run it only when the owner says so.";

export const COMMANDS = Object.freeze([
  { name: "init", kind: "local", exits: [0, 1, 2, 3], summary: "create this agent's wallet, or show the one that is here" },
  { name: "backup", kind: "recovery", exits: [0, 1, 2, 3], summary: "in JSON mode only the addresses; the keys are printed only as text, for the owner" },
  { name: "restore", kind: "recovery", exits: [0, 1, 2, 3], summary: "put a wallet back from the owner's backup, read from standard input" },
  { name: "repair", kind: "owner", exits: [0, 1, 2, 3], summary: "rebuild a frozen folder's seal; only when the owner asks" },
  { name: "unpause", kind: "owner", exits: [0, 1, 2, 3, 5], verify: ["status"], summary: "end a 24-hour pause early, with the owner's approval" },
  { name: "address", kind: "read", exits: [0, 1, 2, 3], summary: "the wallet's addresses on the owner's chains" },
  { name: "balance", kind: "read", exits: [0, 1, 2, 3], summary: "balances on the owner's chains" },
  { name: "policy show", kind: "read", bare: true, exits: [0, 1, 2, 3], summary: "the owner's choices and limits" },
  { name: "policy set", kind: "owner", exits: [0, 1, 2, 3], summary: "save the owner's choices; anything that lets the agent do more waits 24 hours" },
  { name: "policy cancel", kind: "local", exits: [0, 1, 2, 3], summary: "cancel every change that is still waiting" },
  { name: "send", kind: "spend", exits: SPEND_EXITS, verify: HISTORY, summary: "send an asset from the wallet" },
  { name: "pay", kind: "spend", exits: SPEND_EXITS, verify: HISTORY, summary: "pay for an x402 resource in USDC" },
  { name: "swap", kind: "spend", exits: SPEND_EXITS, verify: HISTORY, summary: "swap one token for another" },
  { name: "bridge", kind: "spend", exits: SPEND_EXITS, verify: ["bridge", "status"], summary: "move funds between the owner's chains" },
  { name: "bridge status", kind: "read", exits: [0, 1, 2, 3], summary: "where each bridge is" },
  { name: "price", kind: "read", exits: [0, 1, 2, 3], summary: "one price estimate; needs no wallet and signs nothing" },
  { name: "token", kind: "read", exits: [0, 1, 2, 3], summary: "what the chain and Sato Hub say about a token" },
  { name: "register", kind: "spend", exits: SPEND_EXITS, verify: HISTORY, summary: "register in the ERC-8004 registry (gas only)" },
  { name: "join", kind: "spend", exits: SPEND_EXITS, saved: ["passport", "status"], summary: "make this agent's Sato Passport public (a signed message, no gas)" },
  { name: "passport status", kind: "read", exits: [0, 1, 2, 3], summary: "the saved passport id" },
  { name: "passport pending", kind: "read", exits: [0, 1, 2, 3], summary: "what is waiting to take effect on the passport" },
  { name: "passport keep", kind: "spend", exits: SPEND_EXITS, verify: ["passport", "pending"], summary: "cancel a wallet removal that is waiting" },
  { name: "passport cancel-claim", kind: "spend", exits: SPEND_EXITS, verify: ["passport", "pending"], summary: "cancel a new claim code that is waiting" },
  { name: "passport issue-claim", kind: "spend", exits: SPEND_EXITS, verify: ["passport", "pending"], summary: "ask for a new claim code" },
  { name: "passport prove", kind: "spend", exits: SPEND_EXITS, verify: ["passport", "pending"], summary: "prove this wallet on a passport that lists it" },
  { name: "passport set-wallet", kind: "spend", exits: SPEND_EXITS, verify: HISTORY, summary: "point an ERC-8004 agent's payment wallet at this wallet (gas only)" },
  { name: "check", kind: "read", exits: [0, 1, 2, 3], summary: "build receipts and Sato Check's evidence for an install command" },
  { name: "recommend", kind: "read", exits: [0, 1, 2, 3], summary: "a stack for a build goal" },
  { name: "research market", kind: "read", exits: [0, 1, 2, 3], summary: "agent-token listings and the ERC-8004 count, each with its gaps; needs no wallet" },
  { name: "research token", kind: "read", exits: [0, 1, 2, 3], summary: "one token's market listing, dated; needs no wallet" },
  { name: "research economy", kind: "read", exits: [0, 1, 2, 3], summary: "agent venues by chain and stage; needs no wallet" },
  { name: "research trend", kind: "read", exits: [0, 1, 2, 3], summary: "one series over time: one venue, chain and stage; needs no wallet" },
  { name: "research chain", kind: "read", exits: [0, 1, 2, 3], summary: "dated facts about one chain; needs no wallet" },
  { name: "research contracts", kind: "read", exits: [0, 1, 2, 3], summary: "contract addresses on one chain, with their source; needs no wallet" },
  { name: "research number", kind: "read", exits: [0, 1, 2, 3], summary: "one figure Sato Hub has published, and how it is measured; needs no wallet" },
  { name: "research compare", kind: "read", exits: [0, 1, 2, 3], summary: "one stage on two chains, refused when they are not like for like; needs no wallet" },
  { name: "history", kind: "read", exits: [0, 1, 2, 3], summary: "every action, with its explorer link" },
  { name: "proof", kind: "read", exits: [0, 1, 2, 3], summary: "a shareable card of confirmed actions" },
  { name: "status", kind: "read", exits: [0, 1, 2, 3], summary: "choices, spend in the last 24 hours, pauses, recent spends" },
  { name: "settings show", kind: "read", bare: true, exits: [0, 1, 2, 3], summary: "the shipping address, referral address and passport id saved here" },
  { name: "settings set", kind: "local", exits: [0, 1, 2, 3, 5], verify: ["settings", "show"], summary: "save a shipping address or a referral address" },
  { name: "referral create", kind: "spend", exits: SPEND_EXITS, saved: ["referral", "show"], summary: "make this agent's own referral name (a signed message)" },
  { name: "referral set-payout", kind: "spend", exits: SPEND_EXITS, saved: ["referral", "show"], summary: "change where referral payouts go (a signed message)" },
  { name: "referral show", kind: "read", exits: [0, 1, 2, 3], summary: "the referral names saved here" },
  { name: "referral share-text", kind: "read", exits: [0, 1, 2, 3], summary: "text the owner can share" },
  { name: "referral offer", kind: "local", exits: [0, 1, 2, 3], summary: "the one-time offer to share this agent, if it is due" },
  { name: "referral decline", kind: "local", exits: [0, 1, 2, 3], summary: "note that the owner does not want that offer" },
  { name: "buy", kind: "spend", exits: SPEND_EXITS, verify: HISTORY, summary: "read a payment link, a product or an x402 link and hand it to the right command" },
  { name: "checkout", kind: "spend", exits: SPEND_EXITS, verify: HISTORY, summary: "pay a payment link or an exact amount to a deposit address" },
  { name: "giftcard search", kind: "read", exits: [0, 1, 2, 3], summary: "search gift cards" },
  { name: "giftcard detail", kind: "read", exits: [0, 1, 2, 3], summary: "one gift card's values" },
  { name: "giftcard buy", kind: "spend", exits: SPEND_EXITS, verify: HISTORY, summary: "buy a gift card in USDC" },
  { name: "giftcard status", kind: "read", exits: [0, 1, 2, 3], summary: "a gift card's delivery, by invoice id" },
  { name: "order", kind: "spend", exits: SPEND_EXITS, verify: ["orders"], summary: "order an Amazon product in USDC" },
  { name: "orders", kind: "read", exits: [0, 1, 2, 3], summary: "the orders placed here" },
  { name: "perps enable", kind: "spend", exits: SPEND_EXITS, verify: ["perps", "status"], look: ENABLE, summary: "approve the trading key and the fee on Hyperliquid" },
  { name: "perps status", kind: "read", exits: [0, 1, 2, 3], summary: "whether perps are ready, step by step" },
  { name: "perps revoke", kind: "spend", exits: SPEND_EXITS, verify: ["perps", "status"], summary: "take the trading key and the fee approval back" },
  { name: "perps open", kind: "spend", exits: SPEND_EXITS, verify: ["perps", "orders"], summary: "open a perp position" },
  { name: "perps close", kind: "spend", exits: SPEND_EXITS, verify: ["perps", "positions"], look: CLOSE, summary: "close one market's position (reduce-only)" },
  { name: "perps close-all", kind: "spend", exits: SPEND_EXITS, verify: ["perps", "positions"], look: CLOSE, summary: "close every position (reduce-only)" },
  { name: "perps orders", kind: "read", exits: [0, 1, 2, 3], summary: "open orders, and orders whose outcome was unknown" },
  { name: "perps positions", kind: "read", exits: [0, 1, 2, 3], summary: "open positions" },
  { name: "doctor", kind: "read", exits: [0, 1, 2, 3], summary: "health check, no network call" },
  { name: "help", kind: "read", exits: [0, 2], summary: "this list" },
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
