// The facilitator: the outside service that checks a buyer's signed payment (POST /verify), puts it on the chain (POST /settle) and
// says what it supports (GET /supported). It is a third party: every answer is read field by field, and anything unclear about a
// settlement is "unknown", never "failed", because the money may have moved.

import { isAddress as isSolanaAddress } from "@solana/kit";
import { UsageError } from "../errors.js";
import { clean } from "../text.js";
import { userAgent } from "../version.js";

/** Lists Base, Arbitrum, Polygon and Solana mainnet and, at the time of writing, takes a small number of payments without a key (docs/sell.md). */
export const DEFAULT_FACILITATOR = "https://facilitator.payai.network";
const VERIFY_TIMEOUT_MS = 15_000;
const SETTLE_TIMEOUT_MS = 60_000;
const SUPPORTED_TIMEOUT_MS = 15_000;
const MAX_ANSWER_BYTES = 1_000_000;

export const isLoopback = (hostname) => ["127.0.0.1", "localhost", "[::1]"].includes(hostname);

export function facilitatorUrl(given) {
  let url;
  try {
    url = new URL(given ?? DEFAULT_FACILITATOR);
  } catch {
    throw new UsageError("--facilitator is not a URL");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) throw new UsageError("--facilitator must be https (http only on this computer)");
  if (url.username || url.password || url.search || url.hash) throw new UsageError("--facilitator takes no user name, password, query or fragment");
  return url.href.replace(/\/+$/, "");
}

/** One call: { status, ok, data }. Throws when there is no JSON answer in time. */
async function call(base, path, { body, timeoutMs, fetchImpl = fetch }) {
  const res = await fetchImpl(`${base}/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "user-agent": userAgent(), accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (text.length > MAX_ANSWER_BYTES) throw new Error("the facilitator's answer is too large");
  return { status: res.status, ok: res.ok, data: JSON.parse(text) };
}

const request = (payload, requirements) => ({ x402Version: 2, paymentPayload: payload, paymentRequirements: requirements });
const text = (v) => (typeof v === "string" && v ? clean(v, 200) : null);

/** { valid, payer, reason }. Throws when the facilitator gave no verdict at all. */
export async function verify(base, payload, requirements, { fetchImpl, timeoutMs = VERIFY_TIMEOUT_MS } = {}) {
  const r = await call(base, "verify", { body: request(payload, requirements), timeoutMs, fetchImpl });
  if (typeof r.data?.isValid !== "boolean") throw new Error(`the facilitator gave no verdict (HTTP ${r.status})`);
  const valid = r.ok && r.data.isValid === true;
  return { valid, payer: text(r.data.payer), reason: valid ? null : (text(r.data.invalidReason) ?? "the facilitator refused the payment") };
}

/** { outcome: "settled" | "failed" | "unknown", tx, reason }. Never throws: no answer is "unknown". */
export async function settle(base, payload, requirements, { fetchImpl, timeoutMs = SETTLE_TIMEOUT_MS } = {}) {
  let r;
  try {
    r = await call(base, "settle", { body: request(payload, requirements), timeoutMs, fetchImpl });
  } catch {
    return { outcome: "unknown", tx: null, reason: "the facilitator did not answer" };
  }
  const tx = text(r.data?.transaction);
  if (r.ok && r.data?.success === true && tx && (r.data.network === undefined || r.data.network === requirements.network)) return { outcome: "settled", tx, reason: null };
  const reason = text(r.data?.errorReason);
  // "Failed" only when no transaction is named: one that was sent may still land.
  if (r.data?.success === false && !tx && reason !== "settlement_pending") return { outcome: "failed", tx, reason: reason ?? "the facilitator could not settle" };
  return { outcome: "unknown", tx, reason: reason ?? `the facilitator's answer was not clear (HTTP ${r.status})` };
}

/** What GET /supported lists for this network with x402 version 2 and scheme "exact": null when it is not listed, else { feePayer }. */
export async function supportFor(base, network, { fetchImpl, timeoutMs = SUPPORTED_TIMEOUT_MS } = {}) {
  const r = await call(base, "supported", { timeoutMs, fetchImpl });
  if (!r.ok || !Array.isArray(r.data?.kinds)) throw new Error(`the facilitator did not list what it supports (HTTP ${r.status})`);
  const kind = r.data.kinds.find((k) => k?.x402Version === 2 && k.scheme === "exact" && k.network === network);
  if (!kind) return null;
  const feePayer = kind.extra?.feePayer;
  return { feePayer: typeof feePayer === "string" && isSolanaAddress(feePayer) ? feePayer : null };
}
