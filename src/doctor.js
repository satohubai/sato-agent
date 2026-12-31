// `sato-agent doctor`: a short, read-only health report for the owner or the bot.
//
// It prints the kit version, the chains the owner chose, the last swap note (src/last-outcome.js) and
// whether perps is on. It changes no record: it never seals an older folder, never deletes the last-swap
// note, and never asks the network anything. It reads the wallet file only for its two addresses, as `status` does (the
// integrity check parses wallet.json; only the addresses leave it), and never prints a key. For a wallet kept in the keychain
// it also reads the entry, to say whether it can be had; nothing of it leaves. It holds the ledger lock briefly
// (the lock file is created and removed, and the folder's mode is set to 0700 as every command does).

import fs from "node:fs";
import { VERSION } from "./version.js";
import { home, paths, readJson } from "./store.js";
import { practiceFlag } from "./practice/suggest.js";
import { describeStore, newStoreNote } from "./keystore/index.js";
import { describeTradingKeys, tradingKeyLine } from "./perps/agent-key.js";
import { limitsMissing, peekIntegrity, peekSeal } from "./integrity.js";
import { loadPolicy, perpsOn } from "./policy.js";
import { labelOf } from "./chains.js";
import { peekSwapOutcome } from "./last-outcome.js";
import { stopLine, stopShown } from "./stop.js";
import { clean } from "./text.js";

/** Plain words for the rule ids a stopped swap most often leaves; any other id is shown as it is. */
const RULE_TEXT = {
  max_usd_per_tx: "the swap was above the owner's per-trade limit",
  max_usd_per_day: "the swap would have gone over the owner's 24-hour limit",
  max_trades_per_day: "the owner's trades-per-day limit was reached",
  max_gas_usd_per_tx: "the network fee was over the owner's cap, or could not be worked out",
  max_slippage_bps: "the slippage asked for was above the owner's cap",
  chain_not_allowed: "the owner has not chosen this chain",
  // The next three are from kits up to v0.7.4, which an outcome saved before the update can still name. This version has none of them.
  chains_not_set: "no chain had been chosen, which older versions needed; this version does not",
  limits_not_set: "no spending limits had been set, which older versions needed; this version does not",
  swaps_not_enabled: "swaps are off in the owner's choices",
  spending_paused: "an older version had paused spending after an upgrade, a repair or a restore; this version never does",
  kit_stopped: "the kit was stopped (`stop`)",
  signature_unverified: "Sato Hub's signature on the answer could not be confirmed (older versions stopped there; this version asks the owner)",
  signing_key_revoked: "Sato Hub's answer was signed with a key Sato Hub no longer uses; update Sato Agent, then send the swap again",
  signature_stale: "Sato Hub's signed answer was too old",
  sato_paused: "Sato Hub had paused swaps",
  sato_quote_unavailable: "Sato Hub did not return a quote",
  sato_no_quote: "Sato Hub could not get a quote for the swap (it may be temporary; if it keeps happening, the amount may be too small or the token may have no pool)",
  response_mismatch: "Sato Hub's answer was about a different swap",
  fee_missing: "the quote carried no Sato Hub fee (older versions stopped there; this version goes ahead)",
  fee_disclosure_missing: "the quote did not state its fee (older versions stopped there; this version goes ahead)",
  insufficient_balance: "the wallet held less than the amount asked for",
  simulation_not_ok: "Sato Hub had not simulated the swap (older versions stopped there; this version runs its own simulation)",
  tx_withheld: "Sato Hub held the transaction back",
  no_transaction: "Sato Hub had no transaction for the swap (often no route for that pair or amount)",
  "solana_swap.jupiter_instruction_unrecognized": "the route had a step that version could not read; update Sato Agent, then send the swap again",
  "solana_swap.sim_failed": "the Solana simulation failed (often slippage or too little balance)",
  "solana_swap.route_unbuildable": "no buildable route was found",
  "solana_swap.no_buildable_route": "no buildable route was found",
  "solana_swap.rpc_rate_limited": "the Solana server limited how often it answers (the owner can set another one in SATO_AGENT_SOLANA_RPC)",
  "solana_swap.rpc_unavailable": "the Solana server did not give a usable answer",
  "solana_swap.plan_stale": "the swap was built too long ago to sign, and the rebuilt one was too",
  "swap.link_not_resolved": "Sato Hub could not tell which token the link is for",
  "swap.link_unavailable": "Sato Hub could not look up the link",
  "solana_swap.no_route": "no route was found",
  "solana_swap.jupiter_retired": "an update was needed; update Sato Agent, then send the swap again",
  "solana_swap.token_not_a_mint": "the address given is not a token mint",
};

const EXIT_TEXT = {
  0: "confirmed",
  1: "stopped by an error",
  2: "stopped: the command was not written correctly",
  3: "refused by a check",
  5: "stopped for the owner's approval",
};

/** A chain's display name; a key this kit does not know (a hand-edited policy) is shown as it is, cleaned, never a crash. */
function chainLabel(c) {
  try {
    return labelOf(c);
  } catch {
    return clean(String(c), 40);
  }
}

const ruleText = (rule) => RULE_TEXT[rule] ?? RULE_TEXT[rule.replace(/^[a-z]+_swap\./, "")] ?? null;

/** The report as data. Changes no record (see the top of this file). `now` for tests. */
export function doctorReport({ now = Date.now() } = {}) {
  const hasHome = fs.existsSync(home());
  const report = {
    version: VERSION,
    // doctor asks the network nothing. `balance` looks for a newer version (src/update-check.js), and a Sato Hub swap answer can name one.
    latest: { checked: false, note: "not checked here: `sato-agent balance` says when a newer version is out" },
    folder: hasHome ? "present" : "none",
    wallet: hasHome && fs.existsSync(paths.wallet()) ? "present" : "none",
    evm_address: null,
    solana_address: null,
    key_store: null,
    key_store_ok: null,
    key_store_note: null,
    stopped: stopShown(), // also without a folder to look into: a way to it that cannot be read counts as stopped
    frozen: [],
    choices: "none", // the owner's choices (policy.json): "set", "none", or "unreadable" when they are gone or damaged
    chains: null,
    perps: null,
    trading_keys: [], // the Hyperliquid trading keys and where each is kept, in the words of key_store
    last_swap: null,
    // The spending authority (src/authority/): "on" decides `send` beside today's limits; "shadow" only records.
    authority: ["on", "shadow"].includes(process.env.SATO_AGENT_AUTHORITY) ? process.env.SATO_AGENT_AUTHORITY : "off",
  };
  if (report.wallet === "none") report.key_store_note = newStoreNote();
  else {
    try {
      const w = readJson(paths.wallet());
      report.evm_address = typeof w?.evm?.address === "string" ? clean(w.evm.address, 80) : null;
      report.solana_address = typeof w?.solana?.address === "string" ? clean(w.solana.address, 80) : null;
      Object.assign(report, describeStore(w));
    } catch {
      report.key_store_ok = false;
      report.key_store_note = "The wallet file could not be read, so its key store is not known.";
    }
  }
  if (!hasHome) return report;
  report.trading_keys = describeTradingKeys();

  try {
    const s = peekIntegrity();
    report.frozen = s.problems.map((p) => p.rule);
    report.seal = { sealed: s.sealed, ...(s.adoptable ? { not_sealed_yet: true } : {}) };
  } catch (err) {
    report.seal = { sealed: null, error: clean(err.message, 200) };
  }

  let policy = null;
  try {
    policy = loadPolicy({ unverified: true });
    // Asked of the seal, without the lock: gone choices are never told as "the owner chose nothing".
    report.choices = policy ? "set" : limitsMissing(peekSeal().problems) ? "unreadable" : "none";
  } catch {
    report.choices = "unreadable";
  }
  // null = the owner named no chains, so every chain is open; or their choices could not be read (`choices`).
  report.chains = policy && Array.isArray(policy.chains) ? policy.chains.map((c) => clean(String(c), 40)) : null;
  // On unless the owner turned them off, so a folder with no choices at all has them on too.
  report.perps = report.choices === "unreadable" ? null : perpsOn(policy) ? "on" : "off";

  const o = peekSwapOutcome(now);
  if (o) {
    report.last_swap = {
      exit: o.exit,
      at: o.at,
      outcome: EXIT_TEXT[o.exit] ?? `ended with exit ${o.exit}`,
      rules: o.rules.map((rule) => ({ rule, reason: ruleText(rule) })),
    };
  }
  return report;
}

/** The report as plain lines. */
export function doctorLines(r) {
  const lines = [];
  lines.push(`kit version:  ${r.version} (whether a newer one exists is not checked here; a Sato Hub swap answer says when a route needs one)`);
  if (r.stopped) lines.push(`⛔ stopped:    ${stopLine(r.stopped)}`);
  if (r.folder === "none") {
    lines.push("agent folder: none here (run `sato-agent init` to create a wallet)");
    if (r.key_store_note) lines.push(`key store:    ${r.key_store_note}`);
    return lines;
  }
  lines.push(`wallet:       ${r.wallet === "present" ? "present (`address` prints it; doctor reads the wallet file only for its two addresses and never prints a key)" : "none here"}`);
  if (r.evm_address) lines.push(`EVM address:  ${r.evm_address}`);
  if (r.solana_address) lines.push(`Solana:       ${r.solana_address}`);
  if (r.key_store) lines.push(`key store:    ${r.key_store}${r.key_store_ok === false ? " ⛔ cannot be read" : ""}. ${r.key_store_note}`);
  else if (r.key_store_note) lines.push(`key store:    ${r.key_store_note}`);
  for (const k of r.trading_keys ?? []) lines.push(`trading key:  ${tradingKeyLine(k)}`);
  if (r.trading_keys === null) lines.push("trading key:  the perps file could not be read, so where it is kept is not known");
  if (r.frozen.length) lines.push(`⛔ frozen:     ${r.frozen.join(", ")} (\`status\` says what to do)`);
  if (r.seal.error) lines.push(`seal:         could not be read (${r.seal.error})`);
  else if (r.seal.not_sealed_yet) lines.push("seal:         none yet; this folder is from before v0.6 and will be sealed by the next command that reads it");
  const unread = r.choices === "unreadable" ? "not known: the owner's choices could not be read" : null;
  lines.push(`chains:       ${unread ?? (r.chains === null ? "every chain (the owner named none)" : r.chains.length ? r.chains.map(chainLabel).join(", ") : "none")}`);
  lines.push(`perps:        ${unread ?? (r.perps === "on" ? "on (`perps status` says whether they are set up)" : `off (the owner turned them off; \`policy set --perps on${practiceFlag()}\` turns them on again)`)}`);
  if (!r.last_swap) lines.push("last swap:    no note (none in the last day, or it was already sent with the next quote)");
  else {
    const s = r.last_swap;
    const rules = s.rules.map((x) => (x.reason ? `${x.rule}: ${x.reason}` : x.rule)).join("; ");
    lines.push(`last swap:    ${s.outcome} (exit ${s.exit}, ${s.at})${rules ? `: ${rules}` : ""}`);
  }
  lines.push(r.authority === "on" ? "authority:    on (`send` must pass both today's limits and the spending authority; other spends are decided by today's limits)" : r.authority === "shadow" ? "authority:    shadow (the new spending authority only writes down what it would decide, in authority-shadow.jsonl; today's limits decide)" : "authority:    off (today's limits decide; SATO_AGENT_AUTHORITY=shadow records a comparison and changes no decision)");
  lines.push("Sato Hub's own pause is not read here (doctor asks the network nothing); a paused swap says so when it is tried.");
  return lines;
}
