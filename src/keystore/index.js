// Where the wallet's two private keys are kept. Two stores:
//   file      in wallet.json itself (mode 600, in a folder of mode 700)
//   keychain  one entry in the operating system's keychain; wallet.json then holds the addresses and the entry's name
// wallet.json says which (`key_store`; absent means the file), so a wallet that exists is only ever read from its own store:
// there is no fallback. A new wallet goes in the file unless SATO_AGENT_KEYSTORE=keychain: an agent that runs from cron, over SSH
// or in a container would stop signing at a locked keychain. `keys migrate` moves an existing wallet. The keychain store is a
// preview: it has only run against stand-ins for the two tools.

import { createHash } from "node:crypto";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { PlainError } from "../errors.js";
import { home, writePrivate } from "../store.js";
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
  const v = (process.env.SATO_AGENT_KEYSTORE || "file").trim().toLowerCase();
  if (!STORES.includes(v)) throw new PlainError("SATO_AGENT_KEYSTORE must be file or keychain.");
  return v;
}

/** The store for a wallet that is being written: the file, or the keychain when it was asked for and its write, read and delete test passes. */
export function storeForNewWallet() {
  if (requestedStore() === "file") return "file";
  const test = selfTest();
  if (test.ok) return "keychain";
  throw new KeystoreError(`SATO_AGENT_KEYSTORE=keychain, and the keychain cannot be used here. ${test.reason} Nothing was written.`);
}

// A note that holds no secret, for readers that never open wallet.json (`overview`). Only a keychain wallet leaves one.
const marker = () => join(home(), "keystore.json");

/** Called with the store of each wallet.json that is written. */
export function markStore(store) {
  if (store === "keychain") writePrivate(marker(), `${JSON.stringify({ key_store: "keychain" })}\n`, { atomic: true });
  else fs.rmSync(marker(), { force: true });
}

/** The store of this folder's wallet as that note tells it, without opening wallet.json. */
export function notedStore() {
  try {
    return JSON.parse(fs.readFileSync(marker(), "utf8")).key_store === "keychain" ? "keychain" : null;
  } catch (err) {
    return err.code === "ENOENT" ? "file" : null;
  }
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
export const PREVIEW = "Preview: the keychain store has not yet been run against the real tool on a real machine.";
const IN_KEYCHAIN = `The private keys are in the operating system's keychain, and it must be unlocked for the agent to sign. ${PREVIEW}`;

/** For `doctor` where there is no wallet yet: where `init` would put the keys. It writes and tests nothing. */
export function newStoreNote() {
  let wanted;
  try {
    wanted = requestedStore();
  } catch (err) {
    return err.message;
  }
  if (!keychainTool()) return wanted === "keychain" ? "SATO_AGENT_KEYSTORE=keychain, and this computer has no keychain tool the kit uses: `init` would refuse." : NO_TOOL;
  if (wanted === "file") return "A new wallet's private keys would go in wallet.json (mode 600) in the agent folder.";
  return `A new wallet's private keys would go in the operating system's keychain, which must be unlocked for the agent to sign. ${PREVIEW}`;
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
    const move = keychainTool() ? "`keys migrate --to keychain` moves them to the operating system's keychain (preview)." : NO_TOOL;
    return { key_store: "file", key_store_ok: true, key_store_note: `The private keys are in wallet.json (mode 600) in the agent folder. ${move}` };
  }
  if (!check) return { key_store: "keychain", key_store_ok: null, key_store_note: IN_KEYCHAIN };
  try {
    keychainKeys(wallet);
    return { key_store: "keychain", key_store_ok: true, key_store_note: IN_KEYCHAIN };
  } catch (err) {
    if (!(err instanceof KeystoreError)) throw err;
    return { key_store: "keychain", key_store_ok: false, key_store_note: err.message };
  }
}
