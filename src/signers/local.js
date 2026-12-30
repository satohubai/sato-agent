// The kit's own wallet as a signer adapter: the same key, loaded the same way (src/wallet.js), signing the same bytes as before the
// commands went through this interface. One adapter per family, plus two over objects a command already holds. It signs only; the
// kit broadcasts. The key never leaves the operation that uses it.
//
// The limits it reports are the ones the kit's commands apply when they reserve a spend (src/ledger.js); this adapter counts nothing
// by itself. It looks for the owner's stop before every signature, except for a request whose purpose is exempt
// (src/signers/purposes.js EXEMPTIONS).

import { createKeyPairSignerFromBytes, getTransactionDecoder, getTransactionEncoder, partiallySignTransaction, signBytes } from "@solana/kit";
import { toAccount } from "viem/accounts";
import { evmChainById, evmChainKeys, getChain } from "../chains.js";
import { allowedChains, loadPolicy } from "../policy.js";
import { limitsMissing, peekSeal } from "../integrity.js";
import { storeOf } from "../keystore/index.js";
import { assertNotStopped } from "../stop.js";
import { paths, readJson } from "../store.js";
import { ownAddresses as addresses, evmAccount, solanaSecret, walletExists } from "../wallet.js";
import { otherWalletChosen, outsideAddress } from "../wallet-choice.js";
import { createAdapter } from "./adapter.js";

/**
 * The owner's limits, for display (the file as it is, as `status` shows it). "none": the owner set no cap. No value: the
 * limits could not be read.
 */
function kitLimits() {
  const limit = (kind, value) => ({ enforcedBy: "kit", kind, ...(value === undefined ? {} : { value }) });
  let p;
  try {
    p = loadPolicy({ unverified: true });
    // The owner's file is gone (spending is frozen): that is not "the owner set none".
    if (!p && limitsMissing(peekSeal().problems)) return [limit("per-tx"), limit("window")];
  } catch {
    return [limit("per-tx"), limit("window")];
  }
  p ??= {}; // no choices saved: nothing is capped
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

const shared = { id: "local", keyStore, custody: "local", approval: approvalMode, limits: kitLimits, status: () => (walletExists() && addresses() ? "ready" : "unavailable"), timeoutMs: null, ownErrors: true }; // a wallet that cannot be read throws: unavailable
/** A key or a signer object the caller already holds: there is no wallet file to ask about. */
const held = { status: () => "ready" };
const evmChains = () => evmChainKeys().map((k) => getChain(k).caip2);

const evmOps = (account) => ({
  // The serializer is the chain's own, as viem's wallet client passes it (src/base.js).
  tx: async (tx, { exempt }) => {
    const signer = account();
    const serializer = evmChainById(tx.chainId).viem.serializers?.transaction;
    if (!exempt) assertNotStopped();
    return signer.signTransaction(tx, { serializer });
  },
  typed: async (data, { exempt }) => {
    const signer = account();
    if (!exempt) assertNotStopped();
    return signer.signTypedData(data);
  },
  message: async (message, { exempt }) => {
    const signer = account();
    if (!exempt) assertNotStopped();
    return signer.signMessage({ message });
  },
});

// The accounts that can sign, by the account that stands for each one outside src/signers/ (`clientAccount`).
const SIGNING = new WeakMap();

/**
 * The account a viem client is made with (src/base.js clients): the wallet's address, with signing methods that refuse. The adapters
 * here find the account that signs (`signingAccount`), so what holds a client holds no key. `account`: one handed in by code.
 */
export function clientAccount(account, { own: identity = false } = {}) {
  const refuse = async () => {
    throw new Error("nothing signs with a client's account: a signature goes through the signer adapter (src/signers/)");
  };
  // Another wallet chosen (or named) for EVM: the client carries the approved address and the kit's key is not loaded. `identity`:
  // what proves the kit's own identity (ERC-8004 registration) is signed by the kit's own key whichever wallet is chosen.
  const other = !account && !identity && otherWalletChosen("evm");
  const own = other ? null : (account ?? evmAccount());
  const shown = toAccount({ address: own ? own.address : (outsideAddress("evm") ?? addresses().base), signMessage: refuse, signTransaction: refuse, signTypedData: refuse });
  if (own) SIGNING.set(shown, own);
  else OUTSIDE.add(shown);
  return shown;
}

const OUTSIDE = new WeakSet();
/** True for a client account that stands for another wallet than the kit's own: no local adapter signs for it. */
export const isOutsideAccount = (account) => OUTSIDE.has(account);

/** The account that signs for `account`: itself, unless it is one `clientAccount` made. */
export const signingAccount = (account) => SIGNING.get(account) ?? account;

/**
 * Over a viem client the caller prepared the transaction with (`{ account, wallet }`, src/base.js clients): a transaction is signed
 * through that wallet client, so viem's own chain check and the chain's serializer apply as they always have.
 */
export function createLocalEvmClientAdapter(c) {
  return createAdapter({
    ...shared,
    ...held,
    id: "local",
    family: "evm",
    address: () => c.account.address,
    chains: evmChains(),
    ops: {
      ...evmOps(() => signingAccount(c.account)),
      tx: async (tx, { exempt }) => {
        const chain = evmChainById(tx.chainId).viem;
        if (!exempt) assertNotStopped();
        return c.wallet.signTransaction({ ...tx, account: signingAccount(c.account), chain });
      },
    },
  });
}

/**
 * `deps.account`: what gives the viem account that signs. `deps.address`: its address, when it is not the wallet file's.
 * `purposes`: the only purposes this key signs, when it is not the whole list.
 */
export function createLocalEvmAdapter({ deps = {}, id = "local", purposes } = {}) {
  const account = deps.account ?? (() => evmAccount());
  return createAdapter({
    ...shared,
    ...(deps.address ? held : {}),
    id,
    family: "evm",
    purposes,
    address: deps.address ?? (() => addresses().base),
    chains: evmChains(),
    ops: evmOps(account),
  });
}

/**
 * `deps.secret`: what gives the 64-byte Solana secret that signs. `deps.signer`: a @solana/kit key pair signer the caller already
 * holds, instead. `deps.address`: the address, when it is not the wallet file's.
 */
export function createLocalSvmAdapter({ deps = {} } = {}) {
  const load = deps.signer ?? (async () => createKeyPairSignerFromBytes((deps.secret ?? solanaSecret)()));
  return createAdapter({
    ...shared,
    ...(deps.address ? held : {}),
    family: "svm",
    address: deps.address ?? (() => addresses().solana),
    chains: [getChain("solana").caip2],
    ops: {
      tx: async ({ transaction }, { exempt }) => {
        const signer = await load();
        const unsigned = getTransactionDecoder().decode(transaction);
        if (!exempt) assertNotStopped();
        const signed = await partiallySignTransaction([signer.keyPair], unsigned);
        return new Uint8Array(getTransactionEncoder().encode(signed));
      },
      message: async (message, { exempt }) => {
        const signer = await load();
        if (!exempt) assertNotStopped();
        return new Uint8Array(await signBytes(signer.keyPair.privateKey, message));
      },
    },
  });
}
