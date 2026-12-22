// A buyer's PAYMENT-SIGNATURE header, checked here before anything else is asked or done: it must pay this offer's amount, asset
// and payee, and it gets one key so that it can be used once. The signature itself is the facilitator's to check.

import { createHash } from "node:crypto";
import { getBase64Encoder, getCompiledTransactionMessageDecoder, getTransactionDecoder } from "@solana/kit";
import { isAddress } from "viem";

const MAX_HEADER_CHARS = 48_000;
/** An authorization with less than this left cannot be worked on and then settled. */
export const MIN_LEFT_S = 10;

const bad = (status, reason) => ({ ok: false, status, reason });
const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const digest = (...parts) => {
  const h = createHash("sha256");
  for (const p of parts) h.update(p).update("\n");
  return h.digest("hex");
};

const SYSTEM_PROGRAM = "11111111111111111111111111111111";

/** The bytes a Solana transaction's signatures cover, decoded, or null. Read to their exact end: an appended byte is not another payment. */
export function solanaMessage(base64) {
  try {
    const { messageBytes } = getTransactionDecoder().decode(getBase64Encoder().encode(base64));
    const [message, end] = getCompiledTransactionMessageDecoder().read(messageBytes, 0);
    return end === messageBytes.length ? { bytes: messageBytes, message } : null;
  } catch {
    return null;
  }
}

/** The key one Solana payment is known by: its message, which every copy of it on the chain carries whatever its signatures. */
export const solanaKey = (network, bytes) => digest("svm", network, Buffer.from(bytes));

/**
 * The recent blockhash the message lives by, or null when its first instruction is a system one: a durable-nonce transaction, whose
 * life does not end with a blockhash.
 */
function blockhashOf(message) {
  const first = message.instructions?.[0];
  if (!first || message.staticAccounts?.[first.programAddressIndex] === SYSTEM_PROGRAM) return null;
  return message.lifetimeToken ?? null;
}

/** { ok: true, payload, key, payer, secondsLeft } or { ok: false, status: 400 | 402, reason }. */
export function readPayment(header, requirements, now = Date.now()) {
  if (header.length > MAX_HEADER_CHARS || !/^[A-Za-z0-9+/]+={0,2}$/.test(header)) return bad(400, "the payment header is not base64");
  let payload;
  try {
    payload = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
  } catch {
    return bad(400, "the payment header is not JSON");
  }
  if (!isObject(payload) || payload.x402Version !== 2 || !isObject(payload.accepted) || !isObject(payload.payload)) return bad(400, "not an x402 version 2 payment payload");
  const evm = requirements.network.startsWith("eip155:");
  const same = (a, b) => typeof a === "string" && (evm ? a.toLowerCase() === b.toLowerCase() : a === b);
  const { accepted } = payload;
  for (const [field, matches] of [
    ["scheme", accepted.scheme === requirements.scheme],
    ["network", accepted.network === requirements.network],
    ["asset", same(accepted.asset, requirements.asset)],
    ["amount", accepted.amount === requirements.amount],
    ["payTo", same(accepted.payTo, requirements.payTo)],
  ]) {
    if (!matches) return bad(402, `the payment is for another ${field} than this offer`);
  }

  if (!evm) {
    const transaction = payload.payload.transaction;
    const read = typeof transaction === "string" ? solanaMessage(transaction) : null;
    if (!read) return bad(400, "the payment holds no readable Solana transaction");
    const blockhash = blockhashOf(read.message);
    return { ok: true, payload, key: solanaKey(requirements.network, read.bytes), payer: null, secondsLeft: null, proof: blockhash ? { blockhash } : {} };
  }

  const { authorization: a, signature } = payload.payload;
  if (!isObject(a) || typeof signature !== "string" || !/^0x[0-9a-fA-F]{2,}$/.test(signature)) return bad(400, "the payment holds no signed transfer authorization");
  if (typeof a.from !== "string" || !isAddress(a.from, { strict: false }) || typeof a.nonce !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(a.nonce)) return bad(400, "the authorization's sender or nonce is not readable");
  if (!same(a.to, requirements.payTo)) return bad(402, "the authorization pays another payTo than this offer");
  if (a.value !== requirements.amount) return bad(402, "the authorization is for another amount than this offer");
  const after = Number(a.validAfter);
  const before = Number(a.validBefore);
  const nowS = Math.floor(now / 1000);
  if (!Number.isSafeInteger(after) || !Number.isSafeInteger(before)) return bad(400, "the authorization's time window is not readable");
  if (after > nowS) return bad(402, "the authorization is not valid yet");
  if (before - nowS < MIN_LEFT_S) return bad(402, "the authorization has expired or is about to");
  return { ok: true, payload, key: digest("eip155", requirements.network, requirements.asset.toLowerCase(), a.from.toLowerCase(), a.nonce.toLowerCase()), payer: a.from, secondsLeft: before - nowS, proof: { nonce: a.nonce.toLowerCase(), valid_before: before } };
}
