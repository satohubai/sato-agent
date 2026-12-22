// The facilitator: the outside service that checks a buyer's signed payment (POST /verify), puts it on the chain (POST /settle) and
// says what it supports (GET /supported). It is a third party that the owner names; the kit picks none. Every answer is read field
// by field, and anything unclear about a settlement is "unknown", never "failed", because the money may have moved.
// An API key, when the owner sets one, goes to that facilitator in an Authorization header and nowhere else. Its answers are
// third-party text that could repeat it, so it is taken out of every string read from them.

import { isAddress as isSolanaAddress } from "@solana/kit";
import { UsageError } from "../errors.js";
import { clean } from "../text.js";
import { userAgent } from "../version.js";

export const FACILITATOR_ENV = "SATO_AGENT_X402_FACILITATOR";
export const KEY_ENV = "SATO_AGENT_X402_FACILITATOR_KEY";
const VERIFY_TIMEOUT_MS = 15_000;
const SETTLE_TIMEOUT_MS = 60_000;
const SUPPORTED_TIMEOUT_MS = 15_000;
const MAX_ANSWER_BYTES = 1_000_000;

export const isLoopback = (hostname) => ["127.0.0.1", "localhost", "[::1]"].includes(hostname);

/** `--facilitator`, else SATO_AGENT_X402_FACILITATOR, else null: there is no built-in one. */
export function facilitatorUrl(given, env = process.env) {
  const named = given ?? (env[FACILITATOR_ENV] || undefined);
  if (named === undefined) return null;
  const from = given === undefined ? FACILITATOR_ENV : "--facilitator";
  let url;
  try {
    url = new URL(named);
  } catch {
    throw new UsageError(`${from} is not a URL`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) throw new UsageError(`${from} must be https (http only on this computer)`);
  if (url.username || url.password || url.search || url.hash) throw new UsageError(`${from} takes no user name, password, query or fragment`);
  return url.href.replace(/\/+$/, "");
}

/** What `sell` says when it needs a facilitator and none is named. */
export const NO_FACILITATOR = [
  "No facilitator is named. A facilitator is the outside service that checks each payment and puts it on the chain; the kit picks none for you.",
  `Give --facilitator <https url> or set ${FACILITATOR_ENV}.`,
  "Where to find one: docs/sell.md lists some; https://docs.x402.org/dev-tools/facilitators; `sato-agent research chain <chain>` shows what Sato Hub records about a chain,",
  "and Sato Hub's tool onchain_agent_get_x402_facilitators (over its MCP server) lists what each facilitator's /supported answered, and when.",
].join(" ");

/** The key from the environment, or null. A value that cannot be a header is refused without being repeated. */
export function facilitatorKey(env = process.env) {
  const key = env[KEY_ENV];
  if (!key) return null;
  if (!/^[\x21-\x7e]{8,4096}$/.test(key)) throw new UsageError(`${KEY_ENV} is not a key that can be sent in a header: 8 to 4096 printable characters with no spaces`);
  return key;
}

const without = (value, key) => (key ? value.split(key).join("[key]") : value);

/** One call: { status, ok, data }. Throws when there is no JSON answer in time. No error names the answer or a header. */
async function call(base, path, { body, timeoutMs, key, fetchImpl = fetch }) {
  const res = await fetchImpl(`${base}/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "user-agent": userAgent(),
      accept: "application/json",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (text.length > MAX_ANSWER_BYTES) throw new Error("the facilitator's answer is too large");
  try {
    return { status: res.status, ok: res.ok, data: JSON.parse(text) };
  } catch {
    throw new Error(`the facilitator's answer is not JSON (HTTP ${res.status})`);
  }
}

const request = (payload, requirements) => ({ x402Version: 2, paymentPayload: payload, paymentRequirements: requirements });
const textOf = (v, key) => (typeof v === "string" && v ? clean(without(v, key), 200) : null);

/** { valid, payer, reason }. Throws when the facilitator gave no verdict at all. */
export async function verify(base, payload, requirements, { fetchImpl, key, timeoutMs = VERIFY_TIMEOUT_MS } = {}) {
  const r = await call(base, "verify", { body: request(payload, requirements), timeoutMs, key, fetchImpl });
  if (typeof r.data?.isValid !== "boolean") throw new Error(`the facilitator gave no verdict (HTTP ${r.status})`);
  const valid = r.ok && r.data.isValid === true;
  return { valid, payer: textOf(r.data.payer, key), reason: valid ? null : (textOf(r.data.invalidReason, key) ?? "the facilitator refused the payment") };
}

/** { outcome: "settled" | "failed" | "unknown", tx, reason }. Never throws: no answer is "unknown". */
export async function settle(base, payload, requirements, { fetchImpl, key, timeoutMs = SETTLE_TIMEOUT_MS } = {}) {
  let r;
  try {
    r = await call(base, "settle", { body: request(payload, requirements), timeoutMs, key, fetchImpl });
  } catch {
    return { outcome: "unknown", tx: null, reason: "the facilitator did not answer" };
  }
  const tx = textOf(r.data?.transaction, key);
  if (r.ok && r.data?.success === true && tx && (r.data.network === undefined || r.data.network === requirements.network)) return { outcome: "settled", tx, reason: null };
  const reason = textOf(r.data?.errorReason, key);
  // "Failed" only when no transaction is named: one that was sent may still land.
  if (r.data?.success === false && !tx && reason !== "settlement_pending") return { outcome: "failed", tx, reason: reason ?? "the facilitator could not settle" };
  return { outcome: "unknown", tx, reason: reason ?? `the facilitator's answer was not clear (HTTP ${r.status})` };
}

/** What GET /supported lists for this network with x402 version 2 and scheme "exact": null when it is not listed, else { feePayer }. */
export async function supportFor(base, network, { fetchImpl, key, timeoutMs = SUPPORTED_TIMEOUT_MS } = {}) {
  const r = await call(base, "supported", { timeoutMs, key, fetchImpl });
  if (!r.ok || !Array.isArray(r.data?.kinds)) throw new Error(`the facilitator did not list what it supports (HTTP ${r.status})`);
  const kind = r.data.kinds.find((k) => k?.x402Version === 2 && k.scheme === "exact" && k.network === network);
  if (!kind) return null;
  const feePayer = kind.extra?.feePayer;
  return { feePayer: typeof feePayer === "string" && isSolanaAddress(feePayer) ? feePayer : null };
}
