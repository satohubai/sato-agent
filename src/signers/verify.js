// What a signer is asked for, and whether what came back is that. Nothing here talks to the network or reads a key.
//
// Before a signer is called, `takeRequest` copies the request (only the fields the kit knows). After it answers, `verifyResult`
// compares the signed bytes with that copy: the account that signed, and every part of what was signed. A signer that changed the
// request in place, added a field, or signed with another account is refused, and the caller has nothing to broadcast.

import { createPublicKey, verify as edVerify } from "node:crypto";
import { getBase58Encoder, getTransactionDecoder } from "@solana/kit";
import { isAddress, keccak256, parseTransaction, recoverMessageAddress, recoverTransactionAddress, recoverTypedDataAddress, serializeTransaction } from "viem";

/** A request the kit will not pass on, or an answer it will not accept. The message is the kit's own and holds no key material. */
export class Rejection extends Error {}

const TX_FIELDS = ["chainId", "type", "to", "data", "value", "nonce", "gas", "gasPrice", "maxFeePerGas", "maxPriorityFeePerGas", "accessList"];
// Kinds of transaction the kit never makes. Refused, never dropped: signing without them would not be what was asked.
const NOT_THE_KITS = ["authorizationList", "blobs", "blobVersionedHashes", "maxFeePerBlobGas", "sidecars", "input"];
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const has = (v) => v !== undefined && v !== null;
const same = (a, b) => a.length === b.length && Buffer.from(a).equals(Buffer.from(b));

/** The unsigned form of an EVM transaction: two transactions with the same bytes here are the same transaction. */
function unsignedEvm(tx) {
  const { r, s, v, yParity, from, ...rest } = tx;
  return serializeTransaction(rest);
}

/** The digest of the unsigned transaction. Throws on a transaction that cannot be serialized. */
export const evmDigest = (tx) => keccak256(unsignedEvm(tx));

function evmTx(payload, complete) {
  if (!isObject(payload)) throw new Rejection("a transaction was expected");
  const extra = NOT_THE_KITS.filter((k) => has(payload[k]) && !(Array.isArray(payload[k]) && payload[k].length === 0));
  if (extra.length) throw new Rejection(`the kit does not sign a transaction with ${extra.join(", ")}`);
  const tx = {};
  for (const k of TX_FIELDS) if (has(payload[k])) tx[k] = payload[k];
  if (!Number.isSafeInteger(tx.chainId) || tx.chainId <= 0) throw new Rejection("the transaction names no chain (chainId)");
  if (typeof tx.to !== "string" || !isAddress(tx.to)) throw new Rejection("the transaction has no valid recipient (to)");
  if (complete) {
    const fee = has(tx.gasPrice) || (has(tx.maxFeePerGas) && has(tx.maxPriorityFeePerGas));
    if (!has(tx.nonce) || !has(tx.gas) || !fee) throw new Rejection("the transaction is not complete (nonce, gas and fees), so what is signed could not be compared with it");
    try {
      unsignedEvm(tx);
    } catch {
      throw new Rejection("the transaction cannot be serialized");
    }
  }
  return tx;
}

function svmWire(bytes) {
  try {
    return getTransactionDecoder().decode(bytes);
  } catch {
    throw new Rejection("the bytes are not a Solana transaction");
  }
}

function svmTx(payload, address) {
  const bytes = payload instanceof Uint8Array ? payload : payload?.transaction;
  if (!(bytes instanceof Uint8Array)) throw new Rejection("a Solana transaction (bytes) was expected");
  const decoded = svmWire(bytes);
  if (!Object.hasOwn(decoded.signatures, address)) throw new Rejection("this wallet is not a signer of that transaction");
  return { transaction: new Uint8Array(bytes), partial: !(payload instanceof Uint8Array) && payload.partial === true };
}

/**
 * The copy of a request that is kept for the comparison. `kind`: "tx", "send", "typed" or "message". Throws Rejection.
 * `address`: the account that is to sign.
 */
export function takeRequest(family, kind, payload, address) {
  if (kind === "tx" || kind === "send") return family === "evm" ? structuredClone(evmTx(payload, kind === "tx")) : svmTx(payload, address);
  if (kind === "typed") {
    if (family !== "evm" || !isObject(payload) || !isObject(payload.domain) || !isObject(payload.types) || !isObject(payload.message) || typeof payload.primaryType !== "string") throw new Rejection("EIP-712 typed data was expected (domain, types, primaryType, message)");
    const { domain, types, primaryType, message } = payload;
    return structuredClone({ domain, types, primaryType, message });
  }
  if (family === "svm") {
    if (!(payload instanceof Uint8Array) || !payload.length) throw new Rejection("a message (bytes) was expected");
    return new Uint8Array(payload);
  }
  if (typeof payload === "string") return payload;
  if (isObject(payload) && (typeof payload.raw === "string" || payload.raw instanceof Uint8Array)) return { raw: structuredClone(payload.raw) };
  throw new Rejection("a message was expected (a string, or { raw })");
}

function svmSignatureValid(address, message, signature) {
  if (!(signature instanceof Uint8Array) || signature.length !== 64) return false;
  const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(getBase58Encoder().encode(address))]), format: "der", type: "spki" });
  return edVerify(null, Buffer.from(message), key, Buffer.from(signature));
}

const OTHER_ACCOUNT = "what came back was not signed by this wallet's account";
const ALTERED = "what was signed is not what was asked for";

async function check({ family, kind, request, address, signed }) {
  if (family === "svm") {
    if (kind === "message") {
      if (!svmSignatureValid(address, request, signed)) throw new Rejection("the signature is not this account's signature of the message asked for");
      return;
    }
    if (!(signed instanceof Uint8Array)) throw new Rejection("no signed transaction came back");
    const asked = svmWire(request.transaction);
    const got = svmWire(signed);
    if (!same(asked.messageBytes, got.messageBytes)) throw new Rejection(ALTERED);
    for (const [who, signature] of Object.entries(asked.signatures)) if (signature && !same(signature, got.signatures[who] ?? [])) throw new Rejection("a signature that was already on the transaction was changed");
    if (!svmSignatureValid(address, got.messageBytes, got.signatures[address])) throw new Rejection(OTHER_ACCOUNT);
    if (!request.partial && Object.values(got.signatures).some((s) => !s)) throw new Rejection("another signature is still missing from the transaction");
    return;
  }
  if (typeof signed !== "string" || !/^0x[0-9a-fA-F]+$/.test(signed)) throw new Rejection("no signature came back");
  if (kind === "tx") {
    const parsed = parseTransaction(signed);
    if (unsignedEvm(parsed) !== unsignedEvm(request)) throw new Rejection(ALTERED);
    const from = await recoverTransactionAddress({ serializedTransaction: signed });
    if (from.toLowerCase() !== address.toLowerCase()) throw new Rejection(OTHER_ACCOUNT);
    return;
  }
  const from = kind === "typed" ? await recoverTypedDataAddress({ ...request, signature: signed }) : await recoverMessageAddress({ message: request, signature: signed });
  // A signature over other data recovers to an unrelated address, so this one comparison covers both.
  if (from.toLowerCase() !== address.toLowerCase()) throw new Rejection("the signature is not this account's signature of the data asked for (a smart-account signature cannot be checked by this version)");
}

/**
 * Is `signed` what `request` (from takeRequest) asked of `address`? { ok: true }, or a refusal. Never throws.
 * `kind`: "tx", "typed" or "message"; a signer that broadcasts by itself ("send") gives nothing to check before the send.
 */
export async function verifyResult(args) {
  try {
    await check(args);
    return { ok: true };
  } catch (err) {
    // A parser's own words can quote the value it was given, so only the kit's own sentences are repeated.
    return { status: "refused", by: "adapter", reason: `${err instanceof Rejection ? err.message : "what came back could not be read"}; it was not sent by the kit` };
  }
}
