// What the provider adapters share. A provider's SDK is never a dependency of the kit: the owner installs it, and it is loaded
// here only when their settings name that provider. Credentials come from environment variables or a file the owner names; no
// value of one is ever put in a message, a result or a file of the kit's.

import { createHash } from "node:crypto";
import { refused } from "../adapter.js";

export const HTTP_TIMEOUT_MS = 30_000;

/** A provider that cannot be used, in the shape resolveSigner answers with. */
export const refusal = (reason, missing = ["signer"]) => ({ ...refused(reason), missing });
export const isRefused = (v) => v?.status === "refused";

export const installCommand = (pkg, version) => `npm install -g ${pkg}@${version}`;

/** The optional package, or a refusal that names it and the command to install it. */
export async function loadOptional(pkg, version, load = (name) => import(name)) {
  try {
    return { mod: await load(pkg) };
  } catch (err) {
    const absent = err?.code === "ERR_MODULE_NOT_FOUND" || err?.code === "MODULE_NOT_FOUND";
    const what = absent ? "is not installed" : "could not be loaded";
    return { refusal: refusal(`this wallet needs the optional package ${pkg}, which ${what}. It is not part of the kit; install it yourself, where the kit is installed: ${installCommand(pkg, version)}`, ["package"]) };
  }
}

/**
 * A refusal for a setup that cannot be used yet: a variable that is not set (by name), or a credential's value found in the
 * command line, where other programs on the machine can read it.
 */
export function checkEnv(provider, env, required, secrets = required, argv = process.argv) {
  const missing = required.filter((n) => !env[n]?.trim());
  if (missing.length) return refusal(`${provider} is not set up: set ${missing.join(", ")} in the environment (never as a command argument)`, ["credentials"]);
  const values = secrets.map((n) => env[n]?.trim()).filter((v) => v && v.length >= 8);
  if (argv.some((a) => values.some((v) => String(a).includes(v)) || /PRIVATE KEY-----/.test(String(a)))) {
    return refusal(`a ${provider} credential was given as a command argument; nothing was done. Pass it in the environment only, and replace it: the command line may have been read`, ["credentials"]);
  }
  return null;
}

/** The HTTP status a provider's error carries, or null. */
export const httpStatus = (err) => {
  const s = err?.statusCode ?? err?.status ?? err?.response?.status;
  return Number.isInteger(s) ? s : null;
};

/**
 * What a provider's error means. An answer that says the request was turned down (400, 401, 403, 404, 422) is a refusal: nothing
 * was signed or sent. Anything else is thrown on, and src/signers/adapter.js reads it: after a send it is dispatch_unknown.
 */
export function turnedDown(err, provider) {
  const status = httpStatus(err);
  if (![400, 401, 403, 404, 422].includes(status)) throw err;
  const code = [err?.errorType, err?.code, err?.error?.code, err?.error?.error_type].find((c) => typeof c === "string") ?? "";
  if (/polic|denied|OUTBOUND_TRANSACTION_DENIED/i.test(code)) return { status: "refused", by: "policy", reason: `a rule at ${provider} refused it` };
  if (status === 401) return { status: "refused", by: "adapter", reason: `${provider} rejected the credentials` };
  return { status: "refused", by: "adapter", reason: `${provider} turned the request down (HTTP ${status})` };
}

/** `run`, or an error after `ms`: for the reads an adapter makes outside its wrapped operations. */
export function withTimeout(run, ms = HTTP_TIMEOUT_MS) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("timed out"), { name: "TimeoutError" })), ms);
  });
  return Promise.race([Promise.resolve().then(run), late]).finally(() => clearTimeout(timer));
}

/** A value JSON can carry: bigints as decimal strings, bytes as 0x hex. */
export function jsonSafe(value) {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return `0x${Buffer.from(value).toString("hex")}`;
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, jsonSafe(v)]));
  return value;
}

/**
 * A key a provider uses to drop a repeat of the same request (also a repeat its own SDK makes). The same job, intent and payload
 * give the same key; a rebuilt transaction gives a new one. In the shape of a UUID v4, which the providers accept.
 */
export function idempotencyKey(ctx, kind, payload) {
  const h = createHash("sha256").update(JSON.stringify([ctx.requestId, ctx.intentDigest, kind, jsonSafe(payload)])).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** A limit the provider enforces. `readAt` only for one that was read back now. */
export const providerLimit = (kind, value, readAt) => ({ enforcedBy: "provider", kind, value, ...(readAt ? { readAt } : {}) });

/** The status of an account at a provider, from a read of it. */
export async function readStatus(read) {
  try {
    await withTimeout(read);
    return "ready";
  } catch (err) {
    return [401, 403].includes(httpStatus(err)) ? "needs-auth" : "unavailable";
  }
}

/** Why a read at set-up failed, without the provider's own words. */
export const readFailed = (err) => (httpStatus(err) ? `HTTP ${httpStatus(err)}` : /^[A-Za-z]{1,60}$/.test(err?.name ?? "") ? err.name : "Error");
