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
 *   config   { adapters: { evm, svm } } to use signers of your own (programmatic only), or { signer } to name one
 *            ("local", or an id in src/signers/providers/index.js). The name defaults to the owner's `wallet use` choice,
 *            which the environment cannot override; before any was saved, SATO_AGENT_SIGNER_EVM / _SVM or
 *            SATO_AGENT_SIGNER; then "local" (src/wallet-choice.js)
 *
 * A saved choice carries the address the owner approved: an adapter that shows any other one is refused, here and again before
 * every signature.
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
  let approved = null; // the address `wallet use` pinned
  let fromEnvironment = false;
  if (config.adapters) {
    adapter = config.adapters[fam];
    if (!adapter) return no(`no ${fam} signer was supplied; the kit's own wallet is not used in its place`, ["signer"]);
  } else {
    let name = config.signer;
    if (!name) {
      let choice;
      try {
        choice = (await import("../wallet-choice.js")).chosenSigner(fam);
      } catch {
        return no("which wallet the owner chose cannot be read (signers.json); no other signer is used in its place", ["signer"]);
      }
      if (choice.problem) return no(choice.problem, ["signer"]);
      name = choice.id;
      approved = choice.address;
      fromEnvironment = choice.from === "environment";
    }
    if (name === "local") {
      const local = await import("./local.js"); // here, not at the top: a caller with its own signers never loads the kit's wallet
      adapter = fam === "evm" ? local.createLocalEvmAdapter() : local.createLocalSvmAdapter();
    } else {
      const { openProvider } = await import("./providers/index.js");
      adapter = await openProvider(name, fam, config.options);
      if (isRefusal(adapter)) return adapter;
    }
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
  // Named only by the environment: nobody approved it, so a job that needs a signature is refused. It can still be asked what it
  // is (`need: []`), and every signature through the adapter it hands back is refused.
  if (fromEnvironment && adapter.id !== "local") {
    const reason = (await import("../wallet-choice.js")).notApproved(adapter.id, fam);
    if (need.length) return no(reason, ["approval"]);
    const never = async () => refused(reason, adapter.id);
    return { ...adapter, ...Object.fromEntries(NEEDS.map((n) => [n, never])) };
  }
  if (!approved) return adapter;
  let shown;
  try {
    shown = await adapter.address();
  } catch {
    return no(`the ${adapter.id} signer could not be asked for its address`, ["signer"]);
  }
  if (!sameAddress(fam, shown, approved)) return no(changedAddress(adapter.id, fam, shown, approved), ["address"]);
  return boundTo(adapter, fam, approved);
}

// An EVM address is the same in either letter case; a Solana address is not.
const sameAddress = (family, a, b) => (family === "evm" ? String(a).toLowerCase() === String(b).toLowerCase() : String(a) === String(b));

const changedAddress = (id, family, shown, approved) =>
  `the ${id} signer now shows ${String(shown).slice(0, 60)}, and the owner approved ${approved}. Nothing is signed with another account: run \`wallet use ${id} ${family === "svm" ? "solana" : "evm"}\` again, with the owner's approval`;

/** `adapter` that asks for its address before every signature and refuses any other than the approved one. */
function boundTo(adapter, family, approved) {
  const held = (sign) => async (payload, ctx) => {
    let shown;
    try {
      shown = await adapter.address();
    } catch {
      return refused(`the ${adapter.id} signer could not be asked for its address; nothing was signed`, adapter.id);
    }
    if (!sameAddress(family, shown, approved)) return refused(changedAddress(adapter.id, family, shown, approved), adapter.id);
    return sign(payload, ctx);
  };
  return { ...adapter, ...Object.fromEntries(NEEDS.map((name) => [name, held(adapter[name])])) };
}
