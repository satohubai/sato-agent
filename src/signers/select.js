// Which signer does a job. The kit's own wallet unless the caller hands in another one. When another signer is handed in, a
// capability it lacks is a refusal that names it: the kit's own key is never used in its place.

import { chainKeys, getChain } from "../chains.js";
import { METHODS, refused } from "./adapter.js";
import { verifyResult } from "./verify.js";

export { verifyResult };

export const isRefusal = (result) => result?.status === "refused";

const FAMILY = { evm: "evm", solana: "svm" };
const NEEDS = Object.values(METHODS);

/** A chain given by its key ("base") or CAIP-2 id, or null. */
function chainOf(chain) {
  const key = chainKeys().find((k) => k === chain || getChain(k).caip2 === chain);
  return key ? { key, caip2: getChain(key).caip2, family: FAMILY[getChain(key).kind] } : null;
}

const no = (reason, missing = []) => ({ ...refused(reason), missing });

/**
 * resolveSigner({ family, chain, need }, config) → the adapter, or { status: "refused", by, reason, missing }.
 *
 *   family   "evm" or "svm"; may be left out when `chain` is given
 *   chain    a chain key or CAIP-2 id
 *   need     which of signTx, sendTx, signTypedData, signMessage the job needs
 *   config   { adapters: { evm, svm } } to use signers of your own (programmatic only), or { signer } to name one;
 *            the name defaults to SATO_AGENT_SIGNER, then "local", which is the only name this version knows
 */
export async function resolveSigner({ family, chain, need = [] } = {}, config = {}) {
  const on = chain === undefined ? null : chainOf(chain);
  if (chain !== undefined && !on) return no(`this kit knows no chain "${String(chain).slice(0, 40)}"`, ["chain"]);
  const fam = family ?? on?.family;
  if (fam !== "evm" && fam !== "svm") return no('say which family of signer: "evm" or "svm"', ["family"]);
  if (on && on.family !== fam) return no(`${on.key} is not an ${fam} chain`, ["chain"]);
  const unknown = need.filter((n) => !NEEDS.includes(n));
  if (unknown.length) return no(`there is no signer capability "${String(unknown[0]).slice(0, 40)}"`, unknown);

  let adapter;
  if (config.adapters) {
    adapter = config.adapters[fam];
    if (!adapter) return no(`no ${fam} signer was supplied; the kit's own wallet is not used in its place`, ["signer"]);
  } else {
    const name = config.signer ?? (process.env.SATO_AGENT_SIGNER?.trim() || "local");
    if (name !== "local") return no(`no signer named "${String(name).slice(0, 40)}" is available: this version can only be told "local", or be handed an adapter in code`, ["signer"]);
    const local = await import("./local.js"); // here, not at the top: a caller with its own signers never loads the kit's wallet
    adapter = fam === "evm" ? local.createLocalEvmAdapter() : local.createLocalSvmAdapter();
  }
  if (adapter.family !== fam) return no(`the supplied signer is for ${adapter.family}, not ${fam}`, ["family"]);

  let state;
  let can;
  try {
    state = await adapter.status();
    if (state !== "ready") return no(`the ${adapter.id} signer is not ready (${state})`, ["ready"]);
    can = await adapter.capabilities();
  } catch {
    return no(`the ${adapter.id} signer could not be asked what it can do`, ["signer"]);
  }
  if (on && !can.chains.includes(on.caip2)) return no(`the ${adapter.id} signer is not set up for ${on.key}`, ["chain"]);
  const missing = need.filter((n) => can[n] !== true);
  if (missing.length) return no(`the ${adapter.id} signer lacks: ${missing.join(", ")}`, missing);
  return adapter;
}
