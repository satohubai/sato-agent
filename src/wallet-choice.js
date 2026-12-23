// Which wallet signs, per family, and the address the owner approved for it: signers.json, sealed by src/integrity.js.
//
//   { "schema": 1, "signers": { "evm": { "id", "address" }, "svm": { "id", "address" } } }
//
// Written only by `wallet use`, after the owner's approval. Once it has been saved both families are in it and the environment is
// never read again. Before that, SATO_AGENT_SIGNER_EVM / _SVM / SATO_AGENT_SIGNER may name a signer: it can be listed and
// described, and it signs nothing and receives nothing until `wallet use` has approved and pinned its address. A choice never
// moves, exports or deletes the kit's own key. This file holds no key and no credential.

import { createHash, randomUUID } from "node:crypto";
import { PlainError } from "./errors.js";
import { isPractice } from "./store.js";
import { commitSigners, sealedWallet, signersFile } from "./integrity.js";

const ENV = { evm: "SATO_AGENT_SIGNER_EVM", svm: "SATO_AGENT_SIGNER_SVM" };
const LOCAL = { id: "local", address: null };
const WORD = { evm: "evm", svm: "solana" };

/** Why a signer only the environment names signs nothing, and what to do. */
export const notApproved = (id, family) =>
  `the ${String(id).slice(0, 40)} signer is named only by the environment, and nothing the environment names may sign or spend. The owner chooses it once with \`wallet use ${String(id).slice(0, 40)} ${WORD[family]}\`, which shows and pins its address. The kit's own wallet is not used in its place.`;

/** The saved choice: { signers } (null when none was ever saved), or { problem } when the file is not the one that was sealed. */
function saved() {
  const f = signersFile();
  if (f.problem) return { problem: f.problem };
  if (f.text === null) return { signers: null };
  try {
    const { signers } = JSON.parse(f.text);
    if (signers && typeof signers === "object") return { signers };
  } catch {
    /* told below */
  }
  return { problem: "cannot be read" };
}

/**
 * { id, address, from, problem? } for a family. `from`: "saved", "environment", "default", or "changed" (signers.json is not what
 * the kit wrote: `id` is null and nothing signs). `address` is the one the owner approved, null for the kit's own wallet.
 */
export function chosenSigner(family, env = process.env) {
  // A practice folder signs with its own throwaway wallet only: an outside signer could sign for a real network.
  if (isPractice()) return { ...LOCAL, from: "default" };
  const s = saved();
  if (s.problem) {
    return { id: null, address: null, from: "changed", problem: `the saved wallet choice (signers.json) ${s.problem}. Nothing is signed. Tell the owner; \`wallet use\` chooses again, with their approval.` };
  }
  if (s.signers) {
    const c = s.signers[family] ?? LOCAL;
    return { id: c.id, address: c.address ?? null, from: "saved" };
  }
  const named = env[ENV[family]]?.trim() || env.SATO_AGENT_SIGNER?.trim();
  return named && named !== "local" ? { id: named, address: null, from: "environment" } : { ...LOCAL, from: "default" };
}

// The choice each reservation of this process was made under, so a choice changed while a command runs signs nothing.
const bound = new Map();

/** A digest of the saved choice file as it is now. */
export const choiceDigest = () => {
  const f = signersFile();
  return createHash("sha256").update(`${f.problem ?? ""}\n${f.text ?? ""}`).digest("hex");
};

/** For src/ledger.js: the job `key` reserved while the choice file was `digest`, to be paid by `signer` at `address`. */
export const bindChoice = (key, digest, { signer, signer_address }) => bound.set(String(key), { digest, signer, address: signer_address ?? null });

/**
 * Why the request `requestId` may not be signed by the wallet `signer`, or null. Only a request of a reservation made by this
 * process is held to it (its id is the job's, or the job's and a step). `providers`: the ids of the outside signers.
 */
export function choiceChanged(requestId, signer, providers) {
  for (const [key, held] of bound) {
    if (requestId !== key && !requestId.startsWith(`${key}:`)) continue;
    // The signer may have been opened before the reservation: it must be the one the ledger row names.
    const other = held.signer === "local" ? signer.id !== "local" && providers.includes(signer.id) : signer.id !== held.signer;
    if (other || choiceDigest() !== held.digest) return "the wallet choice changed while this command ran, so nothing was signed. Run it again.";
  }
  return null;
}

/** True unless the kit's own wallet signs for this family: then its key is not to be loaded to sign. */
export const otherWalletChosen = (family) => chosenSigner(family).id !== "local";

/**
 * The address the owner approved for a wallet that is NOT the kit's own, else null. Only a saved choice has one: a signer the
 * environment names moves no address. With a changed choice file it answers null (balances still show the folder's own), and
 * every signature is refused.
 */
export function outsideAddress(family) {
  const c = chosenSigner(family);
  if (c.id === "local" || c.from !== "saved") return null;
  if (!c.address) throw new PlainError(`the saved choice of the ${String(c.id).slice(0, 40)} signer holds no address; the kit's own wallet is not used in its place. \`wallet use\` chooses again, with the owner's approval.`);
  return c.address;
}

/** For what tells somebody where to send money: a changed choice file is said, never answered with another address. */
export function assertChoiceReadable() {
  const c = chosenSigner("evm");
  if (c.problem) throw new PlainError(`${c.problem} No receiving address is given until then.`);
}

/** The seal's two addresses with a chosen wallet's address in its place, or null when there is no sealed wallet. */
export const activeSealed = (sealed) => (sealed ? { evm: outsideAddress("evm") ?? sealed.evm, solana: outsideAddress("svm") ?? sealed.solana } : null);

/** The folder's sealed wallet as the agent receives and spends with it now. */
export const activeSealedWallet = () => activeSealed(sealedWallet());

/** Keep the owner's choice. The caller has the owner's approval. */
export function storeSigner(family, id, address = null) {
  const signers = { evm: LOCAL, svm: LOCAL, ...saved().signers };
  signers[family] = { id, address: id === "local" ? null : address };
  const text = JSON.stringify({ schema: 1, signers }, null, 2) + "\n";
  commitSigners(text, { id: randomUUID(), ts: new Date().toISOString(), kind: "wallet_choice", family, signer: id, address: signers[family].address });
}
