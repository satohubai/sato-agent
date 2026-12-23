// Which signer this agent uses, per family. The environment wins (SATO_AGENT_SIGNER_EVM / _SVM, then SATO_AGENT_SIGNER), then
// what the owner chose with `wallet use`, then the kit's own wallet. A choice never moves, exports or deletes the local key.

import { join } from "node:path";
import { home, readJson, writePrivate } from "../store.js";

const ENV = { evm: "SATO_AGENT_SIGNER_EVM", svm: "SATO_AGENT_SIGNER_SVM" };
const file = () => join(home(), "settings.json");

/** The owner's stored choice for a family, or null. */
export function storedSigner(family) {
  const name = (readJson(file()) ?? {}).signers?.[family];
  return typeof name === "string" && name ? name : null;
}

/** { id, from } for a family: where the choice came from is "environment", "settings" or "default". */
export function chosenSigner(family, env = process.env) {
  const fromEnv = env[ENV[family]]?.trim() || env.SATO_AGENT_SIGNER?.trim();
  if (fromEnv) return { id: fromEnv, from: "environment" };
  const stored = storedSigner(family);
  return stored ? { id: stored, from: "settings" } : { id: "local", from: "default" };
}

/** Keep the owner's choice beside the other settings. `local` removes it. The caller has the owner's approval. */
export function storeSigner(family, id) {
  const prev = readJson(file()) ?? {};
  const signers = { ...prev.signers, [family]: id };
  if (id === "local") delete signers[family];
  writePrivate(file(), JSON.stringify({ ...prev, signers }, null, 2), { atomic: true });
}
