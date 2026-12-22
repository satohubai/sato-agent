// The kit's own wallet as a signer adapter: the same key, loaded the same way (src/wallet.js), signing the same bytes as the kit's
// commands do today. One adapter per family. It signs only; the kit broadcasts. The key never leaves the operation that uses it.
//
// Not used by any command yet. The limits it reports are the ones the kit's commands apply when they reserve a spend (src/ledger.js);
// this adapter counts nothing by itself. It does look for the owner's stop before every signature.

import { createKeyPairSignerFromBytes, getTransactionDecoder, getTransactionEncoder, partiallySignTransaction, signBytes } from "@solana/kit";
import { evmChainById, evmChainKeys, getChain } from "../chains.js";
import { allowedChains, loadPolicy } from "../policy.js";
import { storeOf } from "../keystore/index.js";
import { assertNotStopped } from "../stop.js";
import { paths, readJson } from "../store.js";
import { addresses, evmAccount, solanaSecret, walletExists } from "../wallet.js";
import { createAdapter } from "./adapter.js";

/**
 * The owner's limits, for display (the file as it is, as `status` shows it). "none": the owner set no cap. "not set": no limits
 * yet, so the kit's commands refuse to spend. No value: the limits could not be read.
 */
function kitLimits() {
  const limit = (kind, value) => ({ enforcedBy: "kit", kind, ...(value === undefined ? {} : { value }) });
  let p;
  try {
    p = loadPolicy({ unverified: true });
  } catch {
    return [limit("per-tx"), limit("window")];
  }
  if (!p) return [limit("per-tx", "not set"), limit("window", "not set")];
  const readAt = new Date().toISOString();
  const usd = (v, unit) => (v === null || v === undefined ? "none" : typeof v === "number" ? `${v} ${unit}` : undefined);
  return [
    limit("per-tx", usd(p.max_usd_per_tx, "USD")),
    limit("window", usd(p.max_usd_per_day, "USD per 24 hours")),
    limit("recipient", Array.isArray(p.allow_recipients) ? p.allow_recipients.join(", ") || "no recipient allowed" : "any"),
    limit("chain", allowedChains(p).join(", ") || "no chain allowed"), // as the kit's own checks read it
  ].map((l) => ({ ...l, readAt }));
}

/** "per-tx" when the owner asked to approve every spend; the kit's commands do the asking. */
function approvalMode() {
  try {
    return loadPolicy({ unverified: true })?.approval === "ask" ? "per-tx" : "none";
  } catch {
    return "per-tx";
  }
}

const keyStore = () => storeOf(readJson(paths.wallet()));

const shared = { id: "local", keyStore, custody: "local", approval: approvalMode, limits: kitLimits, status: () => (walletExists() && addresses() ? "ready" : "unavailable"), timeoutMs: null }; // a wallet that cannot be read throws: unavailable

/** `deps.account` (tests): what gives the viem account that signs. */
export function createLocalEvmAdapter({ deps = {} } = {}) {
  const account = deps.account ?? (() => evmAccount());
  return createAdapter({
    ...shared,
    family: "evm",
    address: () => addresses().base,
    chains: evmChainKeys().map((k) => getChain(k).caip2),
    ops: {
      // The serializer is the chain's own, as viem's wallet client passes it (src/base.js).
      tx: async (tx) => {
        const signer = account();
        const serializer = evmChainById(tx.chainId).viem.serializers?.transaction;
        assertNotStopped();
        return signer.signTransaction(tx, { serializer });
      },
      typed: async (data) => {
        const signer = account();
        assertNotStopped();
        return signer.signTypedData(data);
      },
      message: async (message) => {
        const signer = account();
        assertNotStopped();
        return signer.signMessage({ message });
      },
    },
  });
}

/** `deps.secret` (tests): what gives the 64-byte Solana secret that signs. */
export function createLocalSvmAdapter({ deps = {} } = {}) {
  const secret = deps.secret ?? (() => solanaSecret());
  return createAdapter({
    ...shared,
    family: "svm",
    address: () => addresses().solana,
    chains: [getChain("solana").caip2],
    ops: {
      tx: async ({ transaction }) => {
        const signer = await createKeyPairSignerFromBytes(secret());
        const unsigned = getTransactionDecoder().decode(transaction);
        assertNotStopped();
        const signed = await partiallySignTransaction([signer.keyPair], unsigned);
        return new Uint8Array(getTransactionEncoder().encode(signed));
      },
      message: async (message) => {
        const signer = await createKeyPairSignerFromBytes(secret());
        assertNotStopped();
        return new Uint8Array(await signBytes(signer.keyPair.privateKey, message));
      },
    },
  });
}
