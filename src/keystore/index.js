// Where the wallet's two private keys are kept. Two stores:
//   file      in wallet.json itself (mode 600, in a folder of mode 700)
//   keychain  one entry in the operating system's keychain; wallet.json then holds the addresses and the entry's name
// wallet.json says which (`key_store`; absent means the file), so a wallet that exists is only ever read from its own store:
// there is no fallback. SATO_AGENT_KEYSTORE=file|keychain|auto only chooses the store of a wallet that is being written by
// `init` or `restore`. `keys migrate` moves an existing one.

import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { PlainError } from "../errors.js";
import { home } from "../store.js";
import { get, keychainTool, KeystoreError, selfTest } from "./keychain.js";

export { KeystoreError };
export const STORES = Object.freeze(["file", "keychain"]);

/** The store a wallet file's keys are in. */
export function storeOf(wallet) {
  const s = wallet?.key_store;
  if (s === undefined || s === "file") return "file";
  if (s === "keychain") return "keychain";
  throw new KeystoreError("The wallet file names a key store this kit does not know. It may be from a newer kit: update it. Nothing was signed.");
}

export function requestedStore() {
  const v = (process.env.SATO_AGENT_KEYSTORE || "auto").trim().toLowerCase();
  if (v !== "auto" && !STORES.includes(v)) throw new PlainError("SATO_AGENT_KEYSTORE must be file, keychain or auto.");
  return v;
}

/** The store for a wallet that is being written. auto: the keychain when this computer has one that passes a write, read and delete, else the file. */
export function storeForNewWallet() {
  const wanted = requestedStore();
  if (wanted === "file") return "file";
  if (wanted === "auto" && !keychainTool()) return "file";
  const test = selfTest();
  if (test.ok) return "keychain";
  if (wanted === "auto") return "file";
  throw new KeystoreError(`SATO_AGENT_KEYSTORE=keychain, and the keychain cannot be used here. ${test.reason} Nothing was written.`);
}

/** The keychain entry for this folder's wallet: the address, so a person can recognise it, and a mark of the folder. */
export const accountFor = (evmAddress) => `${evmAddress}:${createHash("sha256").update(resolve(home())).digest("hex").slice(0, 12)}`;

export const packKeys = (k) => Buffer.from(JSON.stringify({ evm: k.private_key, solana: k.secret_key_b64 })).toString("base64");

/** The two keys in the keychain entry `account`, as `{ private_key, secret_key_b64 }`, or null when there is no entry. */
export function keysIn(account) {
  const value = get(account);
  if (value === null) return null;
  try {
    const j = JSON.parse(Buffer.from(value, "base64").toString("utf8"));
    if (typeof j.evm === "string" && typeof j.solana === "string") return { private_key: j.evm, secret_key_b64: j.solana };
  } catch {
    /* said below, without the value */
  }
  throw new KeystoreError("The keychain entry for this wallet is not what this kit wrote.");
}

const PUT_BACK = "Nothing was signed, and the kit does not look anywhere else for the keys. Unlock the keychain for this session; if the entry is gone, `restore` with the owner's backup puts the keys back. Tell the owner.";

/** The keys of a wallet kept in the keychain. Throws, with what to do, when they cannot be had. */
export function keychainKeys(wallet) {
  let keys;
  try {
    keys = keysIn(String(wallet.keychain_item));
  } catch (err) {
    if (err instanceof KeystoreError) throw new KeystoreError(`This wallet's private keys are kept in the keychain. ${err.message} ${PUT_BACK}`);
    throw err;
  }
  if (!keys) throw new KeystoreError(`This wallet's private keys are kept in the keychain, and it has no entry for them. ${PUT_BACK}`);
  return keys;
}

const NO_TOOL = "This computer has no keychain tool the kit uses, so the file is the store here (headless Linux and containers use the file).";

/** For `doctor` where there is no wallet yet: where `init` would put the keys. It writes and tests nothing. */
export function newStoreNote() {
  let wanted;
  try {
    wanted = requestedStore();
  } catch (err) {
    return err.message;
  }
  if (wanted === "file") return "A new wallet's private keys would go in wallet.json (SATO_AGENT_KEYSTORE=file).";
  if (!keychainTool()) return wanted === "keychain" ? "SATO_AGENT_KEYSTORE=keychain, and this computer has no keychain tool the kit uses: `init` would refuse." : NO_TOOL;
  return `A new wallet's private keys would go in the operating system's keychain if a write, read and delete test there passes${wanted === "auto" ? ", else in wallet.json" : ""}.`;
}

/** For `status` and `doctor`: `{ key_store, key_store_ok, key_store_note }` of a wallet file's contents. No key leaves it. */
export function describeStore(wallet, { check = true } = {}) {
  let store;
  try {
    store = storeOf(wallet);
  } catch (err) {
    return { key_store: null, key_store_ok: false, key_store_note: err.message };
  }
  if (store === "file") {
    const move = keychainTool() ? "`keys migrate --to keychain` moves them to the operating system's keychain." : NO_TOOL;
    return { key_store: "file", key_store_ok: true, key_store_note: `The private keys are in wallet.json (mode 600) in the agent folder. ${move}` };
  }
  if (!check) return { key_store: "keychain", key_store_ok: null, key_store_note: "The private keys are in the operating system's keychain." };
  try {
    keychainKeys(wallet);
    return { key_store: "keychain", key_store_ok: true, key_store_note: "The private keys are in the operating system's keychain." };
  } catch (err) {
    if (!(err instanceof KeystoreError)) throw err;
    return { key_store: "keychain", key_store_ok: false, key_store_note: err.message };
  }
}
