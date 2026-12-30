// Check that a Sato Hub swap/quote response really came from Sato Hub, and was
// not changed on the way, BEFORE this kit signs anything inside it.
//
// WHY: the response carries the transaction the agent is about to sign. The
// transport is TLS, but the body also passes through proxies, MCP clients,
// caches and log pipelines. Sato Hub signs the body with an Ed25519 key it
// publishes at /.well-known/jwks.json, so the kit can check the exact `tx` it
// is holding is the one Sato Hub produced, and how old it is.
//
// WHAT A VALID SIGNATURE MEANS: origin and integrity, and a time. It does not
// say the transaction is a good idea and it does not say the owner approved
// it. The owner's limits and the kit's own checks still apply after this.
//
// THE SCHEME (Sato Hub lib/signing.ts + lib/signedJson.ts, pinned at
// https://satohub.ai/.well-known/sato-signing.json):
//
//   message = utf8(meta.signature.signed_at) || 0x0A
//             || utf8(canonicalJson(body with meta.signature removed))
//   signature = Ed25519 over message, raw 64 bytes, base64url, detached
//   kid = first 8 hex chars of sha256(raw 32-byte public key)
//
// The `meta` object itself stays in the signed form (only `meta.signature` is
// deleted). `meta.signature` is null when Sato Hub has no signing key set; a
// verifier must treat that as unsigned, which is what this does.
//
// Only node:crypto is used. Every network call has a timeout and names itself.

import { createHash, createPublicKey, verify } from "node:crypto";
import { hubHeaders } from "./version.js";

export const JWKS_URL = "https://satohub.ai/.well-known/jwks.json";
/**
 * The Sato Hub signing keys THIS version of the kit trusts, by kid, each with its raw public key (the JWK `x`). The published list
 * can never ADD a key: a signature under any other kid, or a published key whose bytes differ from the pinned ones, does not verify,
 * so a changed list (a hijacked response, a cache, a proxy) cannot make the kit trust a new key. It can only take one away, by
 * saying so (`isRevoked` below). A list that is down, empty, or simply lacks the key says nothing about it: the answer is then
 * checked against the pinned key (v0.8.0; an empty list used to stop every swap). A kid is only
 * 8 hex characters of the key's hash, so the key itself is pinned too. When Sato Hub rotates its key, a new kit release adds the
 * new kid here (keep the old one while answers signed with it can still be in flight); an older kit warns that it cannot confirm the answer.
 * ROTATION ORDER (Sato Hub side): 1. ship a kit release that pins the new kid (and keeps the old); 2. publish the new key in the JWKS
 * beside the old one, signing with the old; 3. switch `active_kid` to the new key only after bots have had time to upgrade (a kit that
 * does not know the new kid asks its owner about every answer; versions before 0.8.0 refuse them). To retire a key that leaked, publish it marked as revoked;
 * taking it out of the list does not retire it. README: "Sato Hub signing-key rotation".
 * Checked 2026-10-19 against https://satohub.ai/.well-known/jwks.json (active_kid in sato-signing.json: b04bd38b).
 */
export const PINNED_HUB_KEYS = Object.freeze({
  b04bd38b: "O6p4TLC9-KCD0JOA8Uga4cpX5G56DhgOEE884qIk7Zg",
});
const FETCH_TIMEOUT_MS = 15_000;
const MAX_JWKS_BYTES = 64 * 1024; // the real list is one key, a few hundred bytes
// A signed_at slightly ahead of our clock is clock skew, not a forged future.
const CLOCK_SKEW_MS = 30_000;
// An unknown kid triggers ONE re-fetch (a key may have rotated), but never
// more than once a minute, so a stream of bad responses cannot hammer the endpoint.
const REFETCH_MIN_INTERVAL_MS = 60_000;
const JWKS_TTL_MS = 60 * 60_000; // the server sends max-age=3600

/**
 * For tests only: the pinned set that trusts exactly the keys of an injected JWKS (`{ keys: [{ kid, x }] }`). Production code never
 * injects a JWKS, so it is always held to PINNED_HUB_KEYS; the order-quote code passes this alongside the `jwks` it is given.
 */
export const pinnedFromJwks = (jwks) => Object.fromEntries((Array.isArray(jwks) ? jwks : jwks?.keys ?? []).filter((k) => k && typeof k.kid === "string" && typeof k.x === "string").map((k) => [k.kid, k.x]));

/** Why a response could not be shown to come from Sato Hub. `code` is stable; the message is for people. */
export class HubSignatureError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "HubSignatureError";
    this.code = code;
  }
}

/**
 * canonicalJson, ported from Sato Hub lib/signing.ts `canonicalJson`. The two
 * MUST produce identical strings or nothing verifies:
 *   - object keys sorted by code point (the default string sort),
 *   - arrays keep their order (undefined inside an array becomes null),
 *   - no whitespace anywhere,
 *   - undefined and function values are dropped from objects,
 *   - scalars are exactly JSON.stringify's output.
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(",")}]`;
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined && typeof value[k] !== "function")
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

const b64u = (s) => Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64");

// One JWKS per process. { keys, fetchedAt } or null.
let cache = null;

/** Forget the cached JWKS. Tests use this; the kit never needs to. */
export function resetJwksCache() {
  cache = null;
}

/** The key list as JSON. Its size is counted while it is read, so an endless answer cannot fill the memory; past the limit this throws. */
async function readKeyList(res) {
  if (!res.body) return res.json(); // no stream to count
  const chunks = [];
  let bytes = 0;
  for await (const chunk of res.body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_JWKS_BYTES) throw new Error("too large"); // leaving the loop cancels the rest
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function fetchJwks(fetchImpl, now) {
  let res;
  try {
    // A redirect is not followed: the keys come from Sato Hub's own address or from the pinned set above.
    res = await fetchImpl(JWKS_URL, { redirect: "error", headers: { ...hubHeaders(), accept: "application/json" }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (err) {
    throw new HubSignatureError("jwks_unavailable", `could not fetch Sato Hub's signing keys (${err.message}); nothing was signed`);
  }
  if (!res.ok) throw new HubSignatureError("jwks_unavailable", `Sato Hub's signing keys answered HTTP ${res.status}; nothing was signed`);
  let json;
  try {
    json = await readKeyList(res);
  } catch {
    throw new HubSignatureError("jwks_unavailable", `Sato Hub's signing keys were not valid JSON, broke off, or were larger than ${MAX_JWKS_BYTES / 1024} KB; nothing was signed`);
  }
  if (!json || !Array.isArray(json.keys)) throw new HubSignatureError("jwks_unavailable", "Sato Hub's signing keys had no `keys` list; nothing was signed");
  cache = { list: json, fetchedAt: now };
  return json;
}

/** Whether a key list says, in so many words, that `kid` is revoked: `revoked: true` on the key itself, or the kid in a `revoked` list. */
const isRevoked = (list, kid) => (Array.isArray(list?.revoked) && list.revoked.some((r) => r === kid || r?.kid === kid)) || (list?.keys ?? []).some((k) => k?.kid === kid && k.revoked === true);

async function findJwk(kid, { jwks, fetchImpl, now }) {
  const pick = (l) => {
    if (isRevoked(l, kid)) throw new HubSignatureError("key_revoked", `Sato Hub has revoked key ${kid}, which signed this response. A newer version of the kit knows the current key. Nothing was signed`);
    return (l.keys ?? []).find((k) => k && k.kid === kid);
  };
  if (jwks) return pick(Array.isArray(jwks) ? { keys: jwks } : jwks);
  let list = cache && now - cache.fetchedAt < JWKS_TTL_MS ? cache.list : await fetchJwks(fetchImpl, now);
  let jwk = pick(list);
  if (!jwk && cache.fetchedAt !== now && now - cache.fetchedAt >= REFETCH_MIN_INTERVAL_MS) {
    list = await fetchJwks(fetchImpl, now); // the list may have been corrected since we cached it
    jwk = pick(list);
  }
  return jwk;
}

/**
 * Verify `body` (a parsed swap/quote response, or an MCP `structuredContent`)
 * against Sato Hub's published key. Returns { ok: true, kid, signed_at } or
 * throws HubSignatureError (codes: missing_signature, unknown_kid,
 * key_revoked, bad_signature, stale, future).
 *
 * `jwks` (a { keys } object) skips the network entirely; `now` and `fetchImpl`
 * exist so tests are offline and deterministic.
 */
export async function verifyHubSignature(body, { fetchImpl = fetch, now = Date.now(), maxAgeMs = 10 * 60 * 1000, jwks, pinned = PINNED_HUB_KEYS } = {}) {
  const sig = body?.meta?.signature;
  if (!sig || typeof sig !== "object") {
    throw new HubSignatureError("missing_signature", "this response is not signed by Sato Hub (meta.signature is missing or null); refusing to use it");
  }
  if (sig.alg !== "EdDSA" || typeof sig.kid !== "string" || typeof sig.sig !== "string" || typeof sig.signed_at !== "string") {
    throw new HubSignatureError("bad_signature", "the signature block is malformed (expected alg EdDSA with kid, sig and signed_at)");
  }

  // Only a key this kit version knows (before any network call). A rotated key is a reason to upgrade, never to trust the new one.
  const pinnedX = pinned && Object.hasOwn(pinned, sig.kid) ? pinned[sig.kid] : null;
  if (typeof pinnedX !== "string") {
    throw new HubSignatureError("unknown_kid", `the response was signed with key ${sig.kid}, which this version of the kit does not know (it knows ${Object.keys(pinned ?? {}).join(", ") || "none"}). Sato Hub may have rotated its signing key: upgrade the kit before swapping or bridging. Nothing was signed.`);
  }

  let jwk;
  try {
    jwk = await findJwk(sig.kid, { jwks, fetchImpl, now });
  } catch (err) {
    // The published list could not be fetched (an outage, a proxy). The pinned key is the trust root, so an answer signed under a
    // pinned kid is still checked against the pinned key itself: no network needed, and an outage does not block swaps.
    if (!(err instanceof HubSignatureError) || err.code !== "jwks_unavailable") throw err;
  }
  // The same when the list came back empty or without this key: only a list that says "revoked" takes a pinned key away.
  jwk ??= { kty: "OKP", crv: "Ed25519", kid: sig.kid, x: pinnedX };
  if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.x !== "string") {
    throw new HubSignatureError("unknown_kid", `key ${sig.kid} in the published keys is not an Ed25519 key`);
  }
  if (jwk.x !== pinnedX) {
    throw new HubSignatureError("unknown_kid", `the published key ${sig.kid} is not the key this version of the kit has pinned for that id; Sato Hub's published keys changed. Upgrade the kit before swapping or bridging. Nothing was signed.`);
  }
  // A kid is a label. It must also be the hash of the key it names.
  if (createHash("sha256").update(b64u(jwk.x)).digest("hex").slice(0, 8) !== sig.kid) {
    throw new HubSignatureError("unknown_kid", `key ${sig.kid} does not match its own public key`);
  }

  const { signature: _removed, ...metaRest } = body.meta;
  const message = Buffer.concat([Buffer.from(sig.signed_at, "utf8"), Buffer.from([0x0a]), Buffer.from(canonicalJson({ ...body, meta: metaRest }), "utf8")]);
  const raw = b64u(sig.sig);
  let good = false;
  try {
    good = raw.length === 64 && verify(null, message, createPublicKey({ key: jwk, format: "jwk" }), raw); // Ed25519: the algorithm argument is null
  } catch {
    good = false;
  }
  if (!good) throw new HubSignatureError("bad_signature", "the signature does not match this response: it was changed after Sato Hub signed it, or it did not come from Sato Hub");

  // Fresh enough? The signature itself never expires, so the kit enforces it.
  const signedAtMs = Date.parse(sig.signed_at);
  if (!Number.isFinite(signedAtMs)) throw new HubSignatureError("bad_signature", `signed_at is not a date: ${sig.signed_at}`);
  if (signedAtMs - now > CLOCK_SKEW_MS) throw new HubSignatureError("future", `the response is dated in the future (${sig.signed_at}); check this machine's clock`);
  if (now - signedAtMs > maxAgeMs) {
    throw new HubSignatureError("stale", `the response was signed ${Math.round((now - signedAtMs) / 1000)} s ago (limit ${Math.round(maxAgeMs / 1000)} s); ask for a new quote`);
  }
  return { ok: true, kid: sig.kid, signed_at: sig.signed_at };
}
