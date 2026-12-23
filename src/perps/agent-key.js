// Where the Hyperliquid trading (agent) key is kept: the store the wallet's own keys are in (src/keystore/).
//   file      in the sealed perps.json (mode 600), as `private_key`
//   keychain  one entry in the operating system's keychain; perps.json then holds `key_store: "keychain"` and the entry's name
// The record in perps.json says which, so a key is only ever read from there: a folder set up before this keeps its key in the
// file, and signs from it, until `keys migrate` moves it. Nothing here returns a key in a message or a report.

import fs from "node:fs";
import { privateKeyToAccount } from "viem/accounts";
import { accountFor, KeystoreError, storeOf } from "../keystore/index.js";
import * as keychain from "../keystore/keychain.js";
import { paths, readJson } from "../store.js";

export const agentAccount = (network, address) => `perps-${network}:${accountFor(address)}`;

/** The store of one perps.json `agent` record, or null when it names no key (a stand-in, or nothing). */
export const agentKeyStore = (record) => (record?.key_store === "keychain" ? "keychain" : typeof record?.private_key === "string" ? "file" : null);

/** The store the wallet of this folder uses, so the one a new trading key goes in. */
export function walletKeyStore() {
  const w = readJson(paths.wallet());
  return w ? storeOf(w) : "file";
}

const addressOf = (privateKey) => {
  try {
    return privateKeyToAccount(privateKey).address.toLowerCase();
  } catch {
    return null; // viem's message can quote the value it was given
  }
};

/** The private key of a record, or null when its keychain entry is not there. Throws KeystoreError when the keychain cannot be read. */
export function readAgentKey(record) {
  if (agentKeyStore(record) !== "keychain") return record?.private_key ?? null;
  let value;
  try {
    value = keychain.get(String(record.keychain_item));
  } catch (err) {
    if (err instanceof KeystoreError) throw new KeystoreError(`The Hyperliquid trading key is kept in the keychain. ${err.message} Nothing was signed. Unlock the keychain for this session. Tell the owner.`);
    throw err;
  }
  return value === null ? null : Buffer.from(value, "base64").toString("utf8");
}

/** The fields a record holds for this key in `store`. In the keychain the key is written, read back and checked first. */
export function storeAgentKey({ network, address, privateKey, store }) {
  if (store !== "keychain") return { private_key: privateKey };
  const keychain_item = agentAccount(network, address);
  keychain.put(keychain_item, Buffer.from(privateKey).toString("base64"));
  const back = readAgentKey({ key_store: "keychain", keychain_item });
  if (!back || addressOf(back) !== address.toLowerCase()) throw new KeystoreError("The keychain did not give the trading key back as it was. The key was not saved.");
  return { key_store: "keychain", keychain_item };
}

/** Is `privateKey` the key of `address`? */
export const isKeyOf = (privateKey, address) => typeof privateKey === "string" && addressOf(privateKey) === String(address).toLowerCase();

/**
 * The entry that holds this key. `item` is the name on record: the folder may have been moved since it was written, and this
 * folder's own name is then another one. It is used only when it has this network and address. That alone does not stop an
 * edited file: the name and the address come from the same file, so the caller passes `item` only for a key this folder's own
 * spend record says it made (setup.js, eraseEntries).
 */
export function entryName(network, address, item) {
  const start = `perps-${network}:${address}:`;
  return typeof item === "string" && item.startsWith(start) && /^[0-9a-f]{12}$/.test(item.slice(start.length)) ? item : agentAccount(network, address);
}

/** Remove the keychain entry of one trading key: true removed, false it could not be, null it was not there. */
export function eraseAgentKey(network, address, item) {
  if (!keychain.keychainTool()) return null;
  const account = entryName(network, address, item);
  try {
    if (keychain.get(account) === null) return null;
    keychain.remove(account);
    return true;
  } catch (err) {
    if (err instanceof KeystoreError) return false;
    throw err;
  }
}

/**
 * For `doctor`, `status` and `overview`: one `{ network, address, key_store, key_store_ok }` per trading key perps.json names,
 * [] when there is none, null when the file cannot be read. It takes no lock and writes nothing, and no key leaves it.
 * `check: false` opens no keychain (key_store_ok is then null for a key kept there).
 */
export function describeTradingKeys({ check = true } = {}) {
  let state;
  try {
    state = JSON.parse(fs.readFileSync(paths.perps(), "utf8"));
  } catch (err) {
    return err.code === "ENOENT" ? [] : null;
  }
  const out = [];
  for (const [network, n] of Object.entries(state?.networks ?? {})) {
    const a = n?.agent;
    if (!a || a.tombstone) continue;
    const key_store = agentKeyStore(a);
    let key_store_ok = key_store === "file" ? true : null;
    if (key_store === "keychain" && check) {
      try {
        key_store_ok = isKeyOf(readAgentKey(a), a.address);
      } catch (err) {
        if (!(err instanceof KeystoreError)) throw err;
        key_store_ok = false;
      }
    }
    out.push({ network: String(network).slice(0, 20), address: String(a.address).slice(0, 80), key_store, key_store_ok });
  }
  return out;
}

/**
 * The same list worked out from the ledger's `perps` lines, for `overview`, which opens no key file. `key_store_ok` is null:
 * nothing is checked. A line with no `key_store` is from before this, when the key was in perps.json.
 */
export function notedTradingKeys(rows) {
  const current = new Map();
  for (const r of rows) {
    if (r.kind !== "perps") continue;
    if (r.status === "revoked_locally") current.clear();
    else if (r.status === "trading_key_retired") current.delete(r.network);
    else if (r.status === "trading_key_created") current.set(r.network, { network: String(r.network).slice(0, 20), address: String(r.address).slice(0, 80), key_store: r.key_store === "keychain" ? "keychain" : "file", key_store_ok: null });
    else if (r.status === "trading_key_moved" && current.get(r.network)?.address === r.address) current.get(r.network).key_store = r.key_store === "keychain" ? "keychain" : "file";
  }
  return [...current.values()];
}

export const tradingKeyLine = (k) => `${k.network} ${k.address} key_store: ${k.key_store ?? "unknown"}${k.key_store_ok === false ? " ⛔ cannot be read" : ""}`;
