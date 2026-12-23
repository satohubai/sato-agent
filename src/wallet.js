// The agent's own wallet: one EVM key (Base) and one Solana keypair, created on
// the machine the agent runs on. Nothing here talks to the network.
//
// `init` never replaces an existing wallet: replacing it would orphan whatever
// the owner already funded. A folder that had a wallet never takes another one
// (src/integrity.js seals its addresses): `restore` only puts back the same
// wallet, or brings one into a new folder.

import fs from "node:fs";
import { generateKeyPairSync, createPrivateKey, createPublicKey, randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { getBase58Decoder, getBase58Encoder } from "@solana/kit";
import { home, isPractice, paths, readJson, writePrivate } from "./store.js";
import { isEvm } from "./chains.js";
import { PlainError, Refused } from "./errors.js";
import { PAUSE_MS, SEALED_WALLET_VERSION, commitWallet, expectedWallet, inspect, sameWallet, sealedWallet, withLedgerLock, withoutKeys } from "./integrity.js";
import { accountFor, keychainKeys, keysIn, KeystoreError, markStore, packKeys, storeForNewWallet, storeOf, STORES } from "./keystore/index.js";
import * as keychain from "./keystore/keychain.js";
import { outsideAddress } from "./wallet-choice.js";

const b58 = getBase58Decoder(); // bytes -> base58 string
const fromB58 = getBase58Encoder(); // base58 string -> bytes
const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex"); // DER prefix of a raw 32-byte ed25519 seed

function solanaKeypair() {
  const { privateKey } = generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" });
  const seed = Buffer.from(jwk.d, "base64url");
  const pub = Buffer.from(createPublicKey(privateKey).export({ format: "jwk" }).x, "base64url");
  return { address: b58.decode(pub), secret: Buffer.concat([seed, pub]) }; // 64 bytes: seed || public key
}

/** The public key of a 32-byte ed25519 seed. */
function solanaPublic(seed) {
  const key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, Buffer.from(seed)]), format: "der", type: "pkcs8" });
  return Buffer.from(createPublicKey(key).export({ format: "jwk" }).x, "base64url");
}

export function walletExists() {
  return readJson(paths.wallet()) !== null;
}

/** Create the wallet. Throws if one already exists, or if this folder had one. Returns the public addresses only. */
export function initWallet() {
  return withLedgerLock(() => {
    if (walletExists()) throw new Error(`a wallet already exists at ${paths.wallet()}; it is never replaced`);
    // The seal, or without one the ledger's own wallet lines: a folder that had a wallet never gets a new one.
    const sealed = expectedWallet();
    if (sealed) {
      throw new PlainError(
        `This folder's wallet file is missing (it was ${sealed.evm} / ${sealed.solana}). A folder that had a wallet never gets a new one. If the owner kept the backup, \`restore\` puts that wallet back; otherwise use a new NAME (a new launcher and folder).`,
      );
    }
    assertRecordIntact();
    const practice = isPractice();
    // A practice wallet is throwaway: it stays in its folder, never in the computer's keychain.
    const store = practice ? "file" : storeForNewWallet();
    const evmKey = generatePrivateKey();
    const sol = solanaKeypair();
    const created_at = new Date().toISOString();
    const mark = practice ? { practice: true } : {};
    const a = { evm: privateKeyToAccount(evmKey).address, solana: sol.address, ...mark };
    writeWallet({ version: SEALED_WALLET_VERSION, created_at, ...mark }, a, { private_key: evmKey, secret_key_b64: sol.secret.toString("base64") }, store, { exclusive: true });
    commitWallet(a, { id: randomUUID(), ts: created_at, kind: "wallet", status: "created", evm: a.evm, solana: a.solana, ...mark });
    return { base: a.evm, solana: a.solana };
  });
}

/** wallet.json's text. With the keys it is the file store; with a keychain entry's name it holds no key. */
function walletText(head, a, keys, account) {
  const { evm: _evm, solana: _solana, key_store: _store, keychain_item: _item, ...rest } = head;
  const wallet = account
    ? { ...rest, key_store: "keychain", keychain_item: account, evm: { address: a.evm }, solana: { address: a.solana } }
    : { ...rest, evm: { address: a.evm, private_key: keys.private_key }, solana: { address: a.solana, secret_key_b64: keys.secret_key_b64 } };
  return JSON.stringify(wallet, null, 2) + "\n";
}

/** Put the keys in `store` and write wallet.json. In the keychain they are read back before the file is written. */
function writeWallet(head, a, keys, store, how) {
  const account = store === "keychain" ? accountFor(a.evm) : null;
  if (account) keychain.put(account, packKeys(keys));
  writePrivate(paths.wallet(), walletText(head, a, keys, account), how);
  markStore(store);
}

/** A folder whose spend record no longer matches its seal takes no wallet: the owner asks for `repair` first, or uses a new NAME. */
function assertRecordIntact() {
  const broken = inspect().problems.filter((p) => p.rule === "ledger_tampered");
  if (broken.length) throw new PlainError(`This folder's spend record does not match its seal (${broken[0].observed}), so it takes no wallet now. Show the owner; only the owner can ask for \`repair\` first. Or use a new NAME (a new launcher and folder).`);
}

/**
 * The wallet, with its two keys where they always were: `evm.private_key` and `solana.secret_key_b64`. With the keychain store
 * they are fetched only when one of them is read, so a command that needs an address never opens the keychain.
 */
export function loadWallet() {
  const w = readJson(paths.wallet());
  if (!w) throw new Error("no wallet yet: run `sato-agent init` first");
  assertPracticeMatch(w);
  if (storeOf(w) === "file") {
    ownerOnly(paths.wallet());
    return w;
  }
  let keys = null;
  for (const [part, field] of [
    [w.evm, "private_key"],
    [w.solana, "secret_key_b64"],
  ]) {
    // Not enumerable: a wallet object that is printed or stringified carries no key.
    if (part) Object.defineProperty(part, field, { get: () => (keys ??= keychainKeys(w))[field], enumerable: false });
  }
  return w;
}

/**
 * A practice wallet's keys are used in a practice folder only, and a practice folder uses no other wallet's: what was signed for
 * the simulated network must never be valid money elsewhere, and a real key has no business near it. Checked where keys load.
 */
function assertPracticeMatch(w) {
  const marked = w?.practice === true || sealedWallet()?.practice === true;
  if (marked === isPractice()) return;
  const message = marked
    ? "this is a practice wallet, and this folder is not in practice mode: its keys are not used. Nothing was signed. A practice wallet never holds real money."
    : "this folder is in practice mode and the wallet in it is not a practice wallet: its keys are not used. Nothing was signed. `sato-agent practice reset` makes a new practice folder.";
  throw new Refused([{ rule: "practice_wallet_mismatch", limit: null, observed: marked ? "practice wallet" : "real wallet", message }]);
}

/** Close a wallet file that others on this computer could read (a copy made by hand can be). */
function ownerOnly(file) {
  try {
    if (fs.statSync(file).mode & 0o077) fs.chmodSync(file, 0o600);
  } catch {
    /* a read-only folder: the file is read as it is */
  }
}

/** This folder's own wallet, whichever wallet is chosen: init, backup, restore, and the local adapter. */
export function ownAddresses(w = addressFile()) {
  return { base: w.evm.address, solana: w.solana.address };
}

/** wallet.json with its key fields dropped as it is parsed: what loadWallet() does for a command that needs only addresses. */
function addressFile() {
  let w = null;
  try {
    w = JSON.parse(fs.readFileSync(paths.wallet(), "utf8"), withoutKeys);
  } catch {
    return loadWallet(); // no wallet, or a file that cannot be read: said as it always is
  }
  if (!w) return loadWallet();
  if (storeOf(w) === "file") ownerOnly(paths.wallet());
  return w;
}

/**
 * The addresses that hold and spend the agent's money: per family, the chosen wallet's approved address, else this folder's own.
 * The one helper for balances, receiving and quoting. The answer is read now, not later, and the kit's wallet file is opened only
 * when a family still uses the kit's own wallet.
 */
export function addresses(w) {
  if (w) return ownAddresses(w);
  const base = outsideAddress("evm");
  const solana = outsideAddress("svm");
  if (base && solana) return { base, solana };
  const own = ownAddresses();
  return { base: base ?? own.base, solana: solana ?? own.solana };
}

/** One family's active address ("evm" or "svm"). */
export const activeAddress = (family) => outsideAddress(family) ?? ownAddresses()[family === "svm" ? "solana" : "base"];

/**
 * The wallet's address on a chain, given by its key: every EVM chain uses the one 0x key, kept under `addresses().base`
 * (the name the wallet file and every JSON output already use), and Solana has its own.
 */
export const addressFor = (chain, a = addresses()) => (isEvm(chain) ? a.base : a[chain]);

export function evmAccount(w = loadWallet()) {
  try {
    return privateKeyToAccount(w.evm.private_key);
  } catch (err) {
    if (err instanceof KeystoreError) throw err; // the keychain says for itself what is wrong
    // viem's own message can quote the value it was given (a value at or above the curve order is printed in decimal), and an
    // error line goes to the same output an AI host captures: say what is wrong, never the value.
    throw new PlainError("The EVM key in the wallet file cannot be read (it is not a valid private key). Nothing was signed. Tell the owner.");
  }
}

export function solanaSecret(w = loadWallet()) {
  return new Uint8Array(Buffer.from(w.solana.secret_key_b64, "base64"));
}

/**
 * The two private keys in the forms other wallets import: the EVM key as 0x hex (MetaMask: Import account), the Solana key as
 * base58 of its 64 bytes (Phantom and Solflare: Import private key). Only `backup --reveal` prints them, at a terminal, and
 * `backup --to` writes them to a file.
 */
export function backupKeys(w = loadWallet()) {
  return { evm_address: w.evm.address, evm_private_key: w.evm.private_key, solana_address: w.solana.address, solana_private_key: b58.decode(new Uint8Array(Buffer.from(w.solana.secret_key_b64, "base64"))) };
}

const BASE58 = /[1-9A-HJ-NP-Za-km-z]{80,100}/g;
const byteArray = /\[\s*(?:\d{1,3}\s*,\s*){63}\d{1,3}\s*\]/g;

function solanaCandidates(text) {
  const out = [];
  for (const s of new Set(text.match(BASE58) ?? [])) {
    try {
      const b = fromB58.encode(s);
      if (b.length === 64) out.push(Buffer.from(b));
    } catch {
      /* not base58 */
    }
  }
  for (const s of new Set(text.match(byteArray) ?? [])) {
    const b = JSON.parse(s);
    if (b.every((n) => n <= 255)) out.push(Buffer.from(b));
  }
  return [...new Map(out.map((b) => [b.toString("hex"), b])).values()];
}

/**
 * Read a backup: the lines `backup --reveal` printed, the two private keys in any order (EVM as 0x + 64 hex; Solana as base58 of
 * 64 bytes, or the 64-number array some wallets export), or a wallet.json as this kit writes it. Addresses in the text must be
 * the keys' own. Nothing is echoed: errors name what is wrong, never a key.
 */
export function parseBackup(text) {
  if (typeof text !== "string" || !text.trim()) throw new PlainError("restore reads the backup from `--from <file>` or on standard input: the file `backup --to` wrote, the lines `backup --reveal` printed, or the wallet's two private keys.");
  let evmKey = null;
  let sol = null;
  try {
    const j = JSON.parse(text);
    if (typeof j?.evm?.private_key === "string" && typeof j?.solana?.secret_key_b64 === "string") {
      evmKey = j.evm.private_key;
      sol = Buffer.from(j.solana.secret_key_b64, "base64");
    }
  } catch {
    /* not a wallet.json */
  }
  if (!evmKey) {
    const evm = [...new Set((text.match(/\b0x[0-9a-fA-F]{64}\b/g) ?? []).map((k) => k.toLowerCase()))];
    if (evm.length !== 1) throw new PlainError(evm.length ? "The backup has more than one EVM private key; paste only this wallet's." : "No EVM private key found (0x followed by 64 hex characters).");
    evmKey = evm[0];
    const sols = solanaCandidates(text);
    if (sols.length !== 1) throw new PlainError(sols.length ? "The backup has more than one Solana private key; paste only this wallet's." : "No Solana private key found (base58 of 64 bytes, as `backup --reveal` prints it).");
    sol = sols[0];
  }
  let evmAddress;
  try {
    evmAddress = privateKeyToAccount(evmKey).address;
  } catch {
    throw new PlainError("The EVM private key is not a valid key.");
  }
  if (sol.length !== 64) throw new PlainError("The Solana private key must be 64 bytes.");
  const pub = solanaPublic(sol.subarray(0, 32));
  if (!pub.equals(sol.subarray(32))) throw new PlainError("The Solana private key does not hold together (its public half is not its own): check it was copied whole.");
  const solanaAddress = b58.decode(pub);
  for (const a of text.match(/\b0x[0-9a-fA-F]{40}\b/g) ?? []) {
    if (a.toLowerCase() !== evmAddress.toLowerCase()) throw new PlainError(`The EVM address in the backup is not the address of its key (${evmAddress}). Check it was copied whole.`);
  }
  // A whole token only (a longer one, such as a key pasted on that line, is not an address), and never echoed back.
  const labelled = /Solana address[^:\n]*:\s*([1-9A-HJ-NP-Za-km-z]+)/i.exec(text);
  if (labelled && labelled[1] !== solanaAddress) throw new PlainError(`The Solana address in the backup is not the address of its key (${solanaAddress}). Check it was copied whole.`);
  return { evmKey: `0x${evmKey.slice(2).toLowerCase()}`, evm: evmAddress, solSecret: sol, solana: solanaAddress };
}

/** Another folder on this computer that holds the same wallet (one bot folder next to this one), or null. */
function otherFolderWith(a) {
  const mine = resolve(home());
  const dirs = new Set();
  for (const root of [dirname(mine), mine]) {
    try {
      for (const d of fs.readdirSync(root, { withFileTypes: true })) if (d.isDirectory()) dirs.add(resolve(join(root, d.name)));
    } catch {
      /* no such folder */
    }
  }
  dirs.add(dirname(mine));
  dirs.delete(mine);
  for (const d of dirs) {
    let w;
    try {
      w = JSON.parse(fs.readFileSync(join(d, "wallet.json"), "utf8"));
    } catch {
      continue;
    }
    if (typeof w?.evm?.address === "string" && (w.evm.address.toLowerCase() === a.evm.toLowerCase() || w.solana?.address === a.solana)) return d;
  }
  return null;
}

/**
 * Put a wallet back from the owner's backup. In a folder that had this very wallet (its seal names it), the file is put back and
 * the spend record carries on. In a new folder, the wallet comes in and spending is paused for 24 hours: the kit cannot see
 * what it spent before (a Grok Reset loses those lines too). A folder that holds or held a DIFFERENT wallet never takes this
 * one, and a wallet another bot folder on this computer already uses is refused. Returns the addresses, never a key.
 */
export function restoreWallet(text, { now = Date.now() } = {}) {
  const k = parseBackup(text);
  const a = { evm: k.evm, solana: k.solana };
  return withLedgerLock(() => {
    let here;
    try {
      here = readJson(paths.wallet());
    } catch {
      throw new PlainError("The wallet file here cannot be read. A restore never replaces a wallet file: use a new NAME (a new launcher and folder) and restore there.");
    }
    if (here) {
      if (sameWallet({ evm: here.evm?.address, solana: here.solana?.address }, a)) {
        if (storeOf(here) === "file" || keychainHolds(here)) return { restored: false, already: true, base: a.evm, solana: a.solana, paused_until: null };
        // The same wallet, whose keychain entry is gone or cannot be read: the owner's backup puts the keys back. The spend record is still here.
        // It goes back where this wallet's keys were kept, unless SATO_AGENT_KEYSTORE says otherwise.
        const store = process.env.SATO_AGENT_KEYSTORE ? storeForNewWallet() : storeOf(here);
        writeWallet(here, a, { private_key: k.evmKey, secret_key_b64: k.solSecret.toString("base64") }, store, { atomic: true });
        commitWallet(a, { id: randomUUID(), ts: new Date(now).toISOString(), kind: "wallet", status: "restored", evm: a.evm, solana: a.solana });
        return { restored: true, already: false, base: a.evm, solana: a.solana, paused_until: null };
      }
      throw new PlainError(`This folder already holds a different wallet (${here.evm?.address} / ${here.solana?.address}). A restore never replaces a wallet. To bring back ${a.evm} / ${a.solana}, use a new NAME (a new launcher and folder) and restore there.`);
    }
    const held = expectedWallet();
    if (held && !sameWallet(held, a)) throw new PlainError(`This folder belonged to another wallet (${held.evm} / ${held.solana}). A folder that had a wallet never takes another one: use a new NAME (a new launcher and folder) and restore there.`);
    if (!held) assertRecordIntact();
    const sealed = sealedWallet();
    const other = otherFolderWith(a);
    if (other) throw new PlainError(`This wallet is already in use on this computer, in ${other}. Two bots must never share a wallet: each would keep its own limits, so together they could spend twice as much. Use that bot, or ask the owner.`);
    // Only a folder whose readable seal names this very wallet still holds its spend record.
    const pausedUntil = sealed && sameWallet(sealed, a) ? null : new Date(now + PAUSE_MS).toISOString();
    const at = new Date(now).toISOString();
    writeWallet({ version: SEALED_WALLET_VERSION, created_at: at, restored: true }, a, { private_key: k.evmKey, secret_key_b64: k.solSecret.toString("base64") }, storeForNewWallet(), { exclusive: true });
    commitWallet(a, { id: randomUUID(), ts: at, kind: "wallet", status: "restored", evm: a.evm, solana: a.solana, ...(pausedUntil ? { paused_until: pausedUntil } : {}) });
    return { restored: true, already: false, base: a.evm, solana: a.solana, paused_until: pausedUntil };
  });
}

/** Are these two keys the keys of these two addresses? Both addresses are derived again; a value that is no key is a no. */
function keysBelongTo(keys, a) {
  try {
    const sol = Buffer.from(keys.secret_key_b64, "base64");
    if (sol.length !== 64) return false;
    const pub = solanaPublic(sol.subarray(0, 32));
    return pub.equals(sol.subarray(32)) && sameWallet({ evm: privateKeyToAccount(keys.private_key).address, solana: b58.decode(pub) }, a);
  } catch {
    return false;
  }
}

/** Does this wallet's keychain entry give back its own keys? */
function keychainHolds(w) {
  try {
    return keysBelongTo(keychainKeys(w), { evm: w.evm.address, solana: w.solana.address });
  } catch (err) {
    if (err instanceof KeystoreError) return false;
    throw err;
  }
}

/** Temporary files a cut-off rewrite of wallet.json left behind: one of them can hold the keys. Only once wallet.json is good. */
function removeLeftovers() {
  for (const f of fs.readdirSync(home())) if (/^wallet\.json\.\d+\.tmp$/.test(f)) fs.rmSync(join(home(), f), { force: true });
}

/**
 * The keychain entry this folder's wallet no longer needs, removed. Only an entry named for this folder: a copied folder names
 * the original's. false when it could not be removed, null when there was none to remove.
 */
function removeOldEntry(a) {
  if (!keychain.keychainTool()) return null;
  const account = accountFor(a.evm);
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
 * Move this wallet's keys to the other store. Whatever stops it, and wherever, the keys are still in the place wallet.json
 * names: the one write of wallet.json is the moment of the move. Before it the new copy is made and read back, and the
 * addresses derived from it are the sealed ones; the old copy goes only after. Running it again finishes what was left.
 * `at` is called after each step (tests stop it there). Returns addresses and names, never a key.
 */
export function moveKeys(to, { at = () => {} } = {}) {
  if (!STORES.includes(to)) throw new PlainError("Keys can be kept in `keychain` or `file`.");
  return withLedgerLock(() => {
    const w = readJson(paths.wallet());
    if (!w) throw new PlainError("There is no wallet here yet: `init` creates one.");
    const from = storeOf(w);
    const a = { evm: w.evm?.address, solana: w.solana?.address };
    const sealed = sealedWallet();
    if (!sealed || !sameWallet(sealed, a)) throw new PlainError("The wallet file is not the one this folder was sealed with. Nothing was moved. Tell the owner.");
    const keys = from === "keychain" ? keychainKeys(w) : { private_key: w.evm.private_key, secret_key_b64: w.solana.secret_key_b64 };
    if (!keysBelongTo(keys, sealed)) throw new PlainError("The keys do not belong to this folder's sealed addresses. Nothing was moved. Tell the owner.");
    at("read");
    const done = (moved, oldRemoved) => ({ moved, already: !moved, key_store: to, old_copy_removed: oldRemoved, evm_address: a.evm, solana_address: a.solana });
    if (to === from) {
      markStore(to);
      removeLeftovers();
      return done(false, to === "file" ? removeOldEntry(a) !== false : true);
    }

    if (to === "keychain") {
      const test = keychain.selfTest();
      if (!test.ok) throw new KeystoreError(`The keychain cannot be used here. ${test.reason} Nothing was moved: the keys are still in wallet.json.`);
      const account = accountFor(a.evm);
      keychain.put(account, packKeys(keys));
      at("stored");
      const back = keysIn(account);
      if (!back || !keysBelongTo(back, sealed)) throw new KeystoreError("The keychain did not give the keys back as they were. Nothing was moved: the keys are still in wallet.json.");
      at("verified");
      writePrivate(paths.wallet(), walletText(w, a, null, account), { atomic: true });
      markStore("keychain");
      at("switched");
      removeLeftovers();
      return done(true, true);
    }

    writePrivate(paths.wallet(), walletText(w, a, keys, null), { atomic: true });
    markStore("file");
    at("switched");
    const written = readJson(paths.wallet());
    if (!keysBelongTo({ private_key: written.evm.private_key, secret_key_b64: written.solana.secret_key_b64 }, sealed)) throw new PlainError("The wallet file did not take the keys as they were. The keychain entry was kept. Tell the owner.");
    at("verified");
    const removed = w.keychain_item === accountFor(a.evm) ? removeOldEntry(a) !== false : false;
    at("removed");
    removeLeftovers();
    return done(true, removed);
  });
}
