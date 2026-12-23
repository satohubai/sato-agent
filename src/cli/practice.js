// `practice start|status|reset|stop` (docs/practice.md): a separate folder with a throwaway wallet, play money and a simulated
// network. bin/sato-agent.js has already pointed this process at that folder (SATO_AGENT_PRACTICE) before this file runs.

import fs from "node:fs";
import { join } from "node:path";
import { decodeFunctionResult, encodeFunctionData, erc20Abi, formatUnits } from "viem";
import { chainKeys, evmChain, evmChainKeys } from "../chains.js";
import { PlainError, UsageError } from "../errors.js";
import { loadPolicy, setPolicy } from "../policy.js";
import { practiceRequest } from "../practice/chain.js";
import { PRACTICE_PRICES, PRACTICE_START } from "../practice/state.js";
import { PRACTICE_MARKER, ensureHome, home, paths, readJson, withLock, writePrivate } from "../store.js";
import { initWallet, ownAddresses, walletExists } from "../wallet.js";
import { out } from "./io.js";

/** What a practice folder starts with: the same kind of limits the owner sets for real, changed the same way. */
export const PRACTICE_LIMITS = Object.freeze({ perTx: "100", perDay: "500" });
const WARNING = "Play money on a simulated network. Never send real money to these addresses.";

const marked = () => fs.existsSync(join(home(), PRACTICE_MARKER));

async function start() {
  if (marked() && walletExists()) return false;
  // Never turn a folder that holds something else into a practice folder.
  if (!marked() && walletExists()) throw new PlainError(`${home()} already holds a wallet that is not a practice wallet; it is left as it is`);
  ensureHome();
  writePrivate(join(home(), PRACTICE_MARKER), `${JSON.stringify({ practice: true, created_at: new Date().toISOString() })}\n`, { atomic: true });
  if (!walletExists()) initWallet();
  if (!loadPolicy()) await withLock(async () => setPolicy({ ...PRACTICE_LIMITS, chains: chainKeys().join(",") }));
  return true;
}

/** Removes the practice folder, and only a folder that says it is one. */
function remove() {
  if (!fs.existsSync(home())) return false;
  const wallet = readJson(paths.wallet());
  if (!marked() || (wallet && wallet.practice !== true)) throw new PlainError(`${home()} is not a practice folder, so it is not removed`);
  fs.rmSync(home(), { recursive: true, force: true });
  return true;
}

async function balances(address) {
  const rows = [];
  for (const chain of evmChainKeys()) {
    const spec = evmChain(chain);
    const native = BigInt(await practiceRequest(chain, { method: "eth_getBalance", params: [address] }));
    const stable = spec.stables[spec.defaultStable];
    const data = encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [address] });
    const held = decodeFunctionResult({ abi: erc20Abi, functionName: "balanceOf", data: await practiceRequest(chain, { method: "eth_call", params: [{ to: stable.address, data }] }) });
    rows.push({ chain, [spec.native.symbol]: formatUnits(native, spec.native.decimals), [spec.defaultStable]: formatUnits(held, stable.decimals) });
  }
  return rows;
}

async function status(heading) {
  if (!marked() || !walletExists()) {
    return out(`No practice folder yet. \`sato-agent practice start\` makes one at ${home()}. It touches no real wallet and no real network.`, { practice_folder: home(), started: false });
  }
  const addresses = ownAddresses();
  const policy = loadPolicy();
  const rows = await balances(addresses.base);
  const lines = [
    heading,
    `Folder: ${home()}`,
    WARNING,
    `EVM address: ${addresses.base}`,
    `Solana address: ${addresses.solana}`,
    `Limits: $${policy?.max_usd_per_tx ?? "none"} per transaction, $${policy?.max_usd_per_day ?? "none"} per 24 hours (change them with \`policy set --practice\`, as for real).`,
    "Play balances:",
    ...rows.map((r) => `  ${r.chain}: ${Object.entries(r).filter(([k]) => k !== "chain").map(([k, v]) => `${v} ${k}`).join(", ")}`),
    `  solana: starts with ${PRACTICE_START.native.SOL} SOL and ${PRACTICE_START.stable} USDC (\`balance --practice --chain solana\`)`,
    `Practice prices are fixed, not market prices: ${Object.entries(PRACTICE_PRICES).map(([k, v]) => `${k} $${v}`).join(", ")}.`,
    "Add --practice to any command to use this folder.",
  ];
  out(lines.join("\n"), { practice_folder: home(), started: true, addresses, warning: WARNING, limits: { per_tx_usd: policy?.max_usd_per_tx ?? null, per_day_usd: policy?.max_usd_per_day ?? null }, balances: rows, practice_prices_usd: PRACTICE_PRICES });
}

export async function main(command, args) {
  switch (command) {
    case "practice": {
      const sub = args[0] ?? "status";
      if (sub === "status") return status("Practice folder.");
      if (sub === "start") {
        const made = await start();
        return status(made ? "Practice folder ready." : "The practice folder is already here; it is kept as it is (`practice reset` starts over).");
      }
      if (sub === "reset") {
        remove();
        await start();
        return status("Practice folder started over: a new throwaway wallet, fresh play money, an empty record.");
      }
      if (sub === "stop") {
        const removed = remove();
        return out(removed ? "Practice folder removed. Your real folder was not read or changed." : "There is no practice folder to remove.", { removed });
      }
      throw new UsageError("usage: sato-agent practice start|status|reset|stop");
    }
  }
}
