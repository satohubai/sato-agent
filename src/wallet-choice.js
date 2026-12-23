// Which wallet signs, per family, and the address the owner approved for it: signers.json, sealed by src/integrity.js.
//
//   { "schema": 1, "signers": { "evm": { "id", "address" }, "svm": { "id", "address" } } }
//
// Written only by `wallet use`, after the owner's approval. Once it has been saved both families are in it and the environment is
// never read again. Before that, SATO_AGENT_SIGNER_EVM / _SVM / SATO_AGENT_SIGNER may name a signer (a first run). A choice
// never moves, exports or deletes the kit's own key. This file holds no key and no credential.

import { randomUUID } from "node:crypto";
import { PlainError } from "./errors.js";
import { commitSigners, sealedWallet, signersFile } from "./integrity.js";

const ENV = { evm: "SATO_AGENT_SIGNER_EVM", svm: "SATO_AGENT_SIGNER_SVM" };
const LOCAL = { id: "local", address: null };
// Addresses a signer named by the environment answered with in this process: nothing approved them, so none is kept on disk.
const asked = new Map();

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

/** True unless the kit's own wallet signs for this family: then its key is not to be loaded to sign. */
export const otherWalletChosen = (family) => chosenSigner(family).id !== "local";

/** Keep the address a signer named by the environment answered with (src/signers/select.js). */
export const rememberAddress = (family, id, address) => void asked.set(`${family}:${id}`, address);

/**
 * The address of the chosen wallet when it is NOT the kit's own, else null. It never falls back to the kit's address for a
 * wallet it cannot name. With a changed choice file it answers null (balances still show), and every signature is refused.
 */
export function outsideAddress(family) {
  const c = chosenSigner(family);
  if (c.id === "local" || c.from === "changed") return null;
  const address = c.address ?? asked.get(`${family}:${c.id}`);
  if (!address) throw new PlainError(`the ${String(c.id).slice(0, 40)} signer could not be asked for its address; the kit's own wallet is not used in its place`);
  return address;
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
