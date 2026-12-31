// The commands that keep the agent's folder: its wallet, its backup, its limits and a repair.

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { DEFAULT_EVM_CHAIN, evmChainKeys, getChain, labelOf, orList } from "../chains.js";
import { PlainError, Refused, UsageError } from "../errors.js";
import { inspect, repair } from "../integrity.js";
import { record } from "../ledger.js";
import { loadPolicy, setPolicy } from "../policy.js";
import { stopLine, stopShown } from "../stop.js";
import { describeStore, PREVIEW } from "../keystore/index.js";
import { backupTarget, writeBackupFile } from "../keystore/backup-file.js";
import { moveTradingKeys } from "../perps/setup.js";
import { home, paths, readJson, withLock } from "../store.js";
import { practiceFlag } from "../practice/suggest.js";
import { clean } from "../text.js";
import { ownAddresses as addresses, backupKeys, initWallet, moveKeys, restoreWallet, walletExists } from "../wallet.js";
import { flags, out } from "./io.js";
import { policyText } from "./policy-text.js";
import { backupRevealCommand, walletRefusals } from "./sign.js";
import { CHAIN_SET } from "./usage.js";

/**
 * One line telling the owner the Base address is the address on every other EVM chain too, and what to fund it with there
 * (empty when the registry has only one EVM chain). "  Same address on BNB Chain (USDT, a little BNB for gas), Arbitrum (…) …"
 */
function evmSameAddressLine() {
  const others = evmChainKeys().filter((k) => k !== DEFAULT_EVM_CHAIN);
  if (!others.length) return "";
  const fund = (k) => `${labelOf(k)} (${getChain(k).defaultStable}, a little ${getChain(k).native.symbol} for gas)`;
  return `  The Base address is the same address on ${orList(others.map(fund))}.\n`;
}

const WARNING = "These two keys control this wallet on every chain. The wallet needs them to sign; the risk is sending them to someone else. Keep them in a password manager or offline, and never paste them into a website, a form or a chat.";

/** The backup as text: what `backup --reveal` prints and `backup --to` writes, and what `restore` reads back. */
const backupText = (k, { name, how, after }) =>
  [
    `WALLET BACKUP${name ? ` for ${name}` : ""} (${how}; recorded in the ledger)`,
    `⚠ ${WARNING}`,
    "",
    `EVM address (${evmChainKeys().map(labelOf).join(", ")}): ${k.evm_address}`,
    `EVM private key: ${k.evm_private_key}`,
    `Solana address: ${k.solana_address}`,
    `Solana private key (base58): ${k.solana_private_key}`,
    "",
    after,
    "To use the funds without the bot: import the EVM private key into MetaMask (Import account), and the Solana private key into Phantom or Solflare (Import private key).",
  ].join("\n");

const RESTORE_FILE = "To recover this wallet on a new computer: `restore --from <this file>`.";
const RESTORE_PASTE = "To recover this wallet on a new computer: run `restore` in your own terminal and paste these four lines there, then press Enter and Ctrl-D. Never paste them in a chat.";

/** The backup file `restore --from` names. The error says which file and why, never what is in it. */
function readBackupFile(from) {
  if (!from.trim()) throw new UsageError("restore --from <file>");
  try {
    return readFileSync(from, "utf8");
  } catch (err) {
    throw new PlainError(`The backup file ${from} could not be read (${err.code ?? "unknown error"}). Nothing was restored.`);
  }
}

/** A stop outlives `unpause`, `repair` and `restore`, so each says so when there is one: [the line] or []. */
function stillStopped() {
  const s = stopShown();
  return s ? [`⛔ STILL STOPPED: ${stopLine(s)}`] : [];
}

/** The owner's `trade_warnings` as it applies: "ask" until they chose "auto". */
const warningsMode = (p) => (p?.trade_warnings === "auto" ? "auto" : "ask");

export async function main(command, args) {
  const rest = args;
  switch (command) {
    case "init": {
      if (flags.import) return main("restore", rest);
      if (walletExists()) {
        const a = addresses();
        // On a shared computer every bot keeps its own folder (~/.sato-agent/NAME). A wallet here may be ANOTHER bot's: say so, and what to do.
        // NAME is the launcher's folder name; with no SATO_AGENT_HOME the folder is ~/.sato-agent itself and there is no name to repeat.
        const name = process.env.SATO_AGENT_HOME ? basename(home()) : null;
        const notice = name
          ? `A wallet already exists for ${name} (address ${a.base}). If you are a new bot, do not use it: pick a new NAME (for example ${name}-2), write a new launcher, and run init there. Never replace, move or delete another bot's wallet.`
          : `A wallet already exists here (address ${a.base}). If you are a new bot, do not use it: pick a new NAME, write a new launcher, and run init there. Never replace, move or delete another bot's wallet.`;
        return out(`${notice}\n  Base:   ${a.base}\n  Solana: ${a.solana}`, { existing: true, name, notice, ...a });
      }
      const a = initWallet();
      const { key_store } = describeStore(readJson(paths.wallet()), { check: false });
      const kept = key_store === "keychain" ? "in the operating system's keychain (preview; it must be unlocked for the agent to sign)" : "in wallet.json in this agent's folder";
      return out(
        `Created this agent's wallet. Fund only the address for your chain, with what you are willing to let it spend.\n  Base:   ${a.base}  (USDC for payments, a little ETH for gas)\n  Solana: ${a.solana}  (USDC, a little SOL for fees)\n${evmSameAddressLine()}Private keys: kept ${kept} (key_store: ${key_store}).\nNext: \`sato-agent policy set --chains <${CHAIN_SET}> --per-tx <usd|none> --per-day <usd|none>\`. After funding, offer the owner a backup once (\`backup\`).`,
        { created: true, ...a, key_store },
        { next: { by: "owner", action: "choose_limits", args: null, message: "The owner chooses the chains and the limits. Ask in chat; never choose them for the owner." } },
      );
    }
    case "backup": {
      // A wallet file that is not this folder's wallet is never shown as if it were (src/integrity.js).
      // The seal covers addresses, not keys, so the keys are also checked against it (walletRefusals; this only ever refuses a tampered folder).
      const wrong = walletRefusals({ solana: true });
      if (wrong.length) throw new Refused(wrong);
      const name = process.env.SATO_AGENT_HOME ? basename(home()) : null;
      const toFile = flags.to !== undefined;
      if (toFile && flags.reveal) throw new UsageError("backup --to <file> | --reveal (one or the other)");
      if (toFile) {
        // The keys go into the file and nowhere else: the output is the path and the addresses, so it may be read by anyone.
        if (!String(flags.to).trim()) throw new UsageError("backup --to <file>");
        const target = backupTarget(String(flags.to));
        const k = backupKeys();
        writeBackupFile(target, `${backupText(k, { name, how: `written ${new Date().toISOString()}`, after: RESTORE_FILE })}\n`);
        record({ kind: "wallet", status: "backup_written", evm: k.evm_address, solana: k.solana_address });
        return out(
          [
            `Backup written to ${target} (only its owner can read it).`,
            `  EVM:    ${k.evm_address}`,
            `  Solana: ${k.solana_address}`,
            "Copy that file off this computer yourself (a password manager or an offline drive), then delete it here. It holds the keys the wallet signs with; the risk is sending it to someone else.",
          ].join("\n"),
          { reveal: false, keys_in_json: false, written: true, file: target, evm_address: k.evm_address, solana_address: k.solana_address },
          { next: { by: "owner", action: "move_backup", args: null, message: "The owner copies the file off this computer. Do not open, print or send it." } },
        );
      }
      // Machine-readable output is what an AI host captures, stores and replays, so the keys never go in it: --json gets the
      // addresses, and --reveal --json a refusal with the command that prints the keys as text, for the owner to read
      // (backupKeys() is never called for --json). Only the refusal names a path on this computer.
      if (flags.json) {
        if (flags.reveal) {
          throw new Refused([
            {
              rule: "backup_keys_not_in_json",
              limit: null,
              observed: "--json",
              message: `The private keys are never in --json output (a host that reads JSON may keep it). Nothing was shown or recorded. \`backup --to <file>\` writes them to a file instead. To read them on screen, the owner runs \`command\` in their own terminal.`,
              command: backupRevealCommand(),
            },
          ]);
        }
        const a = addresses();
        return out("", { reveal: false, keys_in_json: false, evm_address: a.base, solana_address: a.solana }, { next: { by: "owner", action: "show_backup", args: null, message: "Only when the owner asks for the backup: `backup --to <file>` writes it to a file the owner copies off this computer. No key is printed." } });
      }
      if (!flags.reveal) {
        const a = addresses();
        return out(
          [
            "The backup is this wallet's two private keys. The wallet needs them to sign; the risk is sending them to someone else.",
            "To write them to a file: `backup --to <file>` (a new file outside any git repository). It prints the path and the addresses, no key. Copy the file off this computer yourself.",
            "To read them on screen: `backup --reveal`, typed by you in your own terminal. It refuses when its output is read by a program, so an agent cannot show it in a chat.",
            `  EVM:    ${a.base}`,
            `  Solana: ${a.solana}`,
            "Every backup is recorded in the ledger and counted in `status`.",
          ].join("\n"),
          { reveal: false, evm_address: a.base, solana_address: a.solana },
        );
      }
      // Only for a person at a terminal: a pipe is a program reading the output, and the MCP server marks what it runs.
      if (!process.stdout.isTTY || process.env.SATO_AGENT_MCP === "1") {
        throw new Refused([
          {
            rule: "backup_reveal_needs_terminal",
            limit: "a terminal",
            observed: process.env.SATO_AGENT_MCP === "1" ? "mcp" : "output is not a terminal",
            message: "`backup --reveal` prints the private keys only to a person at a terminal. Nothing was shown or recorded. The owner runs it in their own terminal, or uses `backup --to <file>`, which writes a file and prints no key.",
          },
        ]);
      }
      const k = backupKeys();
      const shown = record({ kind: "wallet", status: "backup_shown", evm: k.evm_address, solana: k.solana_address });
      return out(
        backupText(k, { name, how: `shown ${shown.ts}`, after: RESTORE_PASTE }),
        { reveal: true, shown_at: shown.ts, warning: WARNING, ...k },
      );
    }
    case "restore": {
      // The backup comes from a file or on standard input, never on the command line (where a process list or a log could keep it).
      const r = restoreWallet(flags.from === undefined ? readFileSync(0, "utf8") : readBackupFile(String(flags.from)));
      if (r.already) return out(`This wallet is already here (Base ${r.base}, Solana ${r.solana}). Nothing changed.`, r);
      const next = loadPolicy({ unverified: true }) ? "" : `No limits are set in this folder. If the owner wants some: \`sato-agent policy set --per-tx <usd|none> --per-day <usd|none> [--chains <${CHAIN_SET}>]\`.\n`;
      return out(
        `Restored this agent's wallet from the owner's backup.\n  Base:   ${r.base}\n  Solana: ${r.solana}\n${stillStopped().map((l) => `${l}\n`).join("")}${next}Tell the owner: "I restored your wallet ${r.base} / ${r.solana} from your backup." These must be the addresses the owner funded.`,
        r,
      );
    }
    case "keys": {
      const to = String(flags.to ?? "");
      if (rest.length !== 1 || rest[0] !== "migrate" || !["keychain", "file"].includes(to)) throw new UsageError("keys migrate --to keychain|file");
      // The same check as a backup: keys that are not this folder's sealed wallet are never moved.
      const wrong = walletRefusals({ solana: true });
      if (wrong.length) throw new Refused(wrong);
      // Under the "perps" lock, so no perps command rewrites perps.json in the middle of its trading key's move.
      const r = await withLock(() => ({ ...moveKeys(to), ...moveTradingKeys(to) }), { name: "perps" });
      const where = to === "keychain" ? "the operating system's keychain" : "wallet.json in the agent folder (mode 600)";
      return out(
        [
          r.moved ? `Moved the private keys to ${where}. The addresses are unchanged.` : `The private keys are already in ${where}. Nothing changed.`,
          `  EVM:    ${r.evm_address}`,
          `  Solana: ${r.solana_address}`,
          to === "keychain" ? `The keychain must be unlocked for the agent to sign. ${PREVIEW}` : null,
          ...(r.trading_keys ?? []).map((k) => `  Hyperliquid trading key (${k.network}) ${k.address}: ${k.moved ? "moved with them" : `key_store: ${k.key_store}`}`),
          r.trading_key_note,
          r.old_copy_removed ? null : "A keychain entry for this wallet may be left over: it could not be checked or removed, or it belongs to another folder. The wallet does not use it. Running the same command again tries once more.",
        ].filter(Boolean).join("\n"),
        { ...r, ...(to === "keychain" ? { preview: true } : {}) },
      );
    }
    case "repair": {
      // Under both locks: no spend is checked and no choice is changed while the seal is rebuilt.
      const r = await withLock(async () => withLock(async () => repair(), { name: "policy" }), { name: "spend" });
      if (!r.repaired) return out("Nothing to repair: the ledger, the limits and the wallet match their seal.", r);
      return out(
        [
          "Repaired.",
          "What was wrong:",
          ...r.problems.map((p) => `  ${p.rule}${p.observed ? `: ${clean(p.observed, 300)}` : ""}`),
          "What repair did:",
          ...r.actions.map((x) => `  ${x}`),
          ...stillStopped(),
          stopShown() ? "The folder is no longer frozen." : "Spending works again.",
          "Tell the owner what was wrong and what repair did, as printed here.",
        ].join("\n"),
        r,
      );
    }
    case "unpause": {
      // Kept so an agent that learned it from an older version gets an answer: this version never pauses spending on its own.
      if (rest.length) throw new UsageError("unpause");
      return out(["Nothing to unpause: spending is not paused.", ...stillStopped()].join("\n"), { paused: false });
    }
    case "policy": {
      if (rest[0] === "set") {
        if (flags.allow === "") throw new UsageError("--allow needs a comma-separated list of addresses, or `any`");
        const allow = flags.allow === undefined ? undefined : flags.allow === "any" ? null : flags.allow.split(",").map((s) => s.trim()).filter(Boolean);
        // Under a lock, so two concurrent changes cannot both compare against the
        // same old policy and miss a raise.
        const { policy, raised, raises, first } = await withLock(
          async () =>
            setPolicy({
              perTx: flags["per-tx"],
              perDay: flags["per-day"],
              allowRecipients: allow,
              chains: flags.chains,
              modules: flags.modules,
              unitCaps: flags["unit-cap"],
              checkGate: flags["check-gate"],
              approval: flags.approval,
              onCheckUnavailable: flags["on-check-unavailable"],
              swapSlippageBps: flags["swap-slippage-bps"],
              maxTradesPerDay: flags["max-trades-per-day"],
              maxGasUsdPerTx: flags["max-gas-usd-per-tx"],
              swaps: flags.swaps,
              bridges: flags.bridges,
              purchases: flags.purchases,
              tradeWarnings: flags["trade-warnings"],
              perps: flags.perps,
              perpMarkets: flags["perp-markets"],
              perpMaxOrder: flags["perp-max-order"],
              perpMaxDay: flags["perp-max-day"],
              perpMaxLeverage: flags["perp-max-leverage"],
              perpMaxOrdersPerDay: flags["perp-max-orders-per-day"],
            }),
          { name: "policy" },
        );
        // Every change is in force now. One that lets the agent do more names itself, so the owner hears what changed.
        const head = first ? "Set." : raised ? `Changed, in effect now (${raises.join("; ")}). Logged in the ledger. Tell the owner what changed.` : "Changed, in effect now.";
        return out([head, policyText(policy)].join("\n"), { ...policy, trade_warnings: warningsMode(policy), raised, raises });
      }
      if (rest[0] === "cancel") {
        // Kept so an agent that learned it from an older version gets an answer: a change no longer waits, so there is nothing to cancel.
        return out(`No change is waiting: every change to the limits takes effect at once. To undo one, set the value the owner wants with \`policy set${practiceFlag()}\`.`, { cancelled: [] });
      }
      if (rest[0] !== undefined && rest[0] !== "show") throw new UsageError("policy show | policy set ...");
      const { problems } = inspect(); // an older folder is sealed by the first read
      const p = loadPolicy({ unverified: true }); // shown as it is; a spend reads it only when it matches its seal
      const frozen = problems.length > 0;
      const text = [...problems.map((x) => `⛔ FROZEN (${x.rule}): ${x.message}`), policyText(p, { frozen }), ...(p ? [`set at:          ${p.set_at}`] : [])].join("\n");
      return out(text, { ...(p ?? { policy: null }), trade_warnings: warningsMode(p), ...(frozen ? { frozen: problems.map((x) => x.rule) } : {}) });
    }
  }
}
