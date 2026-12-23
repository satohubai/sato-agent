// `wallet list | use | pair | unpair`: which wallet signs, per family. Addresses are shown; no key or credential ever is.
// Choosing another signer takes the owner's approval, like any setting that changes what signs. The kit's own wallet stays on
// this computer whatever is chosen.

import { PlainError, UsageError } from "../errors.js";
import { sealedWallet } from "../integrity.js";
import { chosenSigner, storeSigner } from "../wallet-choice.js";
import { describeSigner } from "../signers/describe.js";
import { openProvider, providerIds, PROVIDERS } from "../signers/providers/index.js";
import { pair, unpair, walletConnectSession } from "../signers/providers/walletconnect.js";
import { isRefusal } from "../signers/select.js";
import { flags, out } from "./io.js";
import { authorizeOwner } from "./sign.js";

/** The spending commands sign with the chosen wallet. */
export const COMMANDS_USE_CHOICE = true;

const USAGE = "wallet list | wallet use <local|id> <evm|solana> | wallet pair <evm|solana> | wallet unpair";
const NAME = { evm: "EVM", svm: "Solana" };

function familyOf(word) {
  if (word === "evm") return "evm";
  if (word === "solana" || word === "svm") return "svm";
  throw new UsageError(`say which wallet: evm or solana (${USAGE})`);
}

/** One signer's row: { id, family, set_up, address, status, ... }. Never throws; nothing of a key or a credential is in it. */
async function look(id, family) {
  const row = { id, family };
  try {
    if (id === "local") {
      const local = await import("../signers/local.js");
      const described = await describeSigner(family === "evm" ? local.createLocalEvmAdapter() : local.createLocalSvmAdapter());
      return { ...row, ...described, set_up: described.status === "ready", ...(described.status === "ready" ? {} : { note: "no wallet here yet (`sato-agent init`), or it could not be read" }) };
    }
    if (id === "walletconnect") {
      const session = await walletConnectSession(family);
      if (isRefusal(session)) return { ...row, set_up: false, note: session.reason };
      return { ...row, set_up: true, address: session.address, status: "ready", chains: session.chains, approval: "per-tx", custody: "owner-device", expires: session.expires };
    }
    const adapter = await openProvider(id, family);
    if (isRefusal(adapter)) return { ...row, set_up: false, note: adapter.reason };
    return { ...row, ...(await describeSigner(adapter)), set_up: true };
  } catch {
    return { ...row, set_up: false, note: "it could not be asked" };
  }
}

async function list() {
  const signers = [];
  const chosen = { evm: chosenSigner("evm"), solana: chosenSigner("svm") };
  for (const family of ["evm", "svm"]) for (const id of ["local", ...providerIds()]) signers.push(await look(id, family));
  const label = (id) => (id === "local" ? "The kit's own wallet on this computer" : PROVIDERS[id].label);
  const lines = signers.map((s) => {
    const chosenHere = chosen[s.family === "evm" ? "evm" : "solana"];
    const mark = chosenHere.id === s.id ? "*" : " ";
    const what = s.set_up ? `${s.address} (${s.status}, approval: ${s.approval})` : `not set up: ${s.note ?? s.status}`;
    return `${mark} ${NAME[s.family].padEnd(6)} ${s.id.padEnd(16)} ${what}\n           ${label(s.id)}`;
  });
  const problem = chosen.evm.problem ?? null;
  // A chosen signer that now shows another address than the approved one signs nothing until it is approved again.
  const moved = signers.filter((s) => {
    const c = chosen[s.family === "evm" ? "evm" : "solana"];
    return c.id === s.id && c.address && s.set_up && String(s.address).toLowerCase() !== c.address.toLowerCase();
  });
  const warnings = [
    ...(problem ? [problem] : []),
    ...moved.map((s) => `${s.id} (${NAME[s.family]}) now shows another address than the owner approved, so it signs nothing: run \`wallet use ${s.id} ${s.family === "evm" ? "evm" : "solana"}\` again.`),
  ];
  return out([...lines, "", "* chosen. `wallet use <id> <evm|solana>` changes it, with the owner's approval.", ...warnings].join("\n"), { chosen, signers, problem, commands_use_choice: COMMANDS_USE_CHOICE });
}

async function use(id, word) {
  if (!id || word === undefined) throw new UsageError(USAGE);
  const family = familyOf(word);
  if (id !== "local" && !providerIds().includes(id)) throw new UsageError(`no signer named "${String(id).slice(0, 40)}" (known: local, ${providerIds().join(", ")})`);
  const sealed = sealedWallet(); // the choice is saved under the folder's seal
  if (!sealed) throw new PlainError("this folder has no wallet and seal yet: run `sato-agent init` first. Nothing was changed.");
  const row = id === "local" ? null : await look(id, family);
  if (row && !row.set_up) throw new PlainError(`${id} is not ready to be chosen: ${row.note ?? row.status}`);
  const address = row?.address ?? null;
  const fields = { family, signer: id, address, commands_use_choice: COMMANDS_USE_CHOICE };
  const now = chosenSigner(family);
  if (!now.problem && now.id === id && (now.address ?? null) === address) return out(`${NAME[family]} signer is already ${id}.`, { ...fields, changed: false });
  // Hyperliquid's approvals belong to the account that made them, and only that account can end them.
  const held = family === "evm" ? (await import("../perps/setup.js")).perpsHolder() : null;
  if (held && held.account?.toLowerCase() !== (address ?? sealed.evm).toLowerCase()) {
    throw new PlainError(`Hyperliquid perps are still set up for ${held.account ?? "an account that cannot be read"}. Run \`sato-agent perps revoke\` first, so those approvals end while that wallet is still the chosen one; then \`wallet use\` again and \`perps enable\`. Nothing was changed.`);
  }
  const card = [
    `Use a different signer for ${NAME[family]}:`,
    `  from  ${now.id ?? "unknown"}${now.address ? ` (${now.address})` : ""}`,
    `  to    ${id}${address ? ` (${address})` : " (the kit's own wallet on this computer)"}`,
    ...(row?.approval === "per-tx" ? ["  Each request will wait for you on your device."] : []),
    ...(now.problem ? [`  ${now.problem} The other family goes back to the kit's own wallet unless it is chosen again.`] : []),
    "Balances, limits and receiving follow this address from now. The kit's own wallet and its key stay on this computer.",
  ]; // lines, not one string: bin/sato-agent.js joins them when it prints the card
  await authorizeOwner({ cmd: "wallet use", family, signer: id, address: address ?? "local" }, card);
  storeSigner(family, id, address);
  return out(`${NAME[family]} signer is now ${id}${address ? ` (${address})` : ""}.`, { ...fields, changed: true });
}

async function pairWallet(word) {
  const family = familyOf(word);
  // The link goes to stderr for the owner only: whoever opens it first can answer as the wallet, so it is in no JSON document.
  const result = await pair(family, (uri) => console.error(`Open your wallet's WalletConnect scanner and paste this link (or make a QR of it). It is for you only:\n\n${uri}\n\nWaiting up to 5 minutes…`));
  if (isRefusal(result)) throw new PlainError(result.reason);
  return out(`Paired: ${result.address}. It signs nothing until \`wallet use walletconnect ${word}\` chooses it.`, result);
}

async function unpairWallet() {
  const result = await unpair();
  if (isRefusal(result)) throw new PlainError(result.reason);
  return out(`Ended ${result.ended} WalletConnect session(s).`, result);
}

export async function main(command, args) {
  switch (command) {
    case "wallet": {
      const [sub, first, second] = args;
      if (sub === "list") return list();
      if (sub === "use") return use(first, second);
      if (sub === "pair") return pairWallet(first);
      if (sub === "unpair") return unpairWallet();
      throw new UsageError(USAGE);
    }
  }
}
