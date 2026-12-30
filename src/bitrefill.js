// Gift cards, eSIMs and top-ups from Bitrefill, paid by the agent's own wallet with
// x402 in USDC on Base, Arbitrum or Polygon (the bot's own chain). No Bitrefill account and no key: Bitrefill's wallet-only path.
//
//   sign in   POST /x402/connect answers 402 with a "sign-in-with-x" challenge. The kit
//             signs it ONLY if it is an EIP-4361 message for api.bitrefill.com, on Base
//             (Base's chain id), for the agent's own address, with no resources outside
//             api.bitrefill.com and an expiry within the hour (checkSiwxChallenge).
//             Anything else is refused (exit 3). This is the only place the kit ever
//             signs a message. The access token Bitrefill returns is kept in a 0600 file
//             with its expiry, and never printed or logged.
//   search    GET /x402/{gift-cards|esims|topups}/search?q=&country=
//   detail    GET /x402/products/detail?slug=   (the exact package values on offer)
//   invoice   POST /x402/invoice/create         (the price, held about 15 minutes)
//   approve   the price card is the owner's approval intent (purchase setting, src/purchase.js)
//   pay       POST /x402/invoice/pay, through the kit's own x402 payer (src/x402.js) with the
//             price bound to the invoice and the payee pinned to Bitrefill's address
//   deliver   GET /x402/invoice/status until `all_delivered` or a failure
//
// Codes are bearer secrets: anyone holding one can spend it. They are written to a 0600
// file under the agent's folder and printed once, on one clearly labelled line of the
// command's final output. They never go in the ledger, an error message or a log.
//
// No Sato Hub fee is charged on gift cards. Sato Hub may earn Bitrefill's affiliate
// commission instead (BITREFILL_REF below).

import fs from "node:fs";
import { join } from "node:path";
import { holdPreview } from "./preview.js";
import { localHmac } from "./settings.js";
import { parseSiweMessage } from "viem/siwe";
import { getAddress } from "viem";
import { limitHelp, loadPolicy } from "./policy.js";
import { record } from "./ledger.js";
import { Refused } from "./errors.js";
import { walletNotSealed } from "./integrity.js";
import { activeSealedWallet as sealedWallet } from "./wallet-choice.js";
import { accountMessageSigner, evmAccountAdapter } from "./signers/sign.js";
import { home, ensureHome, readJson, writePrivate } from "./store.js";
import { usdcUnits, unitsToText, unitsToUsd } from "./amount.js";
import { chainKeys, chainsWith, evmChain, isKnownChain, labelList, labelOf, orList } from "./chains.js";
import { assertNotStopped, assertNotStoppedBeforeSending } from "./stop.js";
import { clean } from "./text.js";
import { userAgent } from "./version.js";
import { GIFTCARD_AUTH_WINDOW_S, pay } from "./x402.js";
import { checkLimits, purchaseGate, refuse } from "./purchase.js";

export const BITREFILL_API = "https://api.bitrefill.com";
export const BITREFILL_DOMAIN = "api.bitrefill.com";
/** Bitrefill's x402 payee on Base (its wallet-only docs, and every 402 it served on 2026-10-09). A payment to anyone else is refused. */
export const BITREFILL_PAY_TO = "0x480CD46E6faDe651a0437DeaddA53D5c8e7D846A";
/**
 * Sato Hub's Bitrefill affiliate code. Empty until the owner's application is approved. Bitrefill documents `?ref=` only on
 * its MCP URL, and the wallet-only x402 path this kit uses documents no referral parameter, so it is not appended anywhere
 * yet. When Bitrefill documents one for this path, it is added here and only where they document it.
 */
export const BITREFILL_REF = "";
/**
 * The chains Bitrefill's agent API takes: the registry's chains with the `giftcards` feature (Base, Arbitrum, Polygon; its
 * challenges list no others, SPIKES.md section 7). The first is the default for a caller that names none (Base, as in v0.3).
 * One sign-in is signed for ONE of them, and the invoice is paid on that same chain.
 */
export const GIFT_CHAINS = chainsWith("giftcards");
const GIFT = evmChain(GIFT_CHAINS[0]);
const giftChain = (key) => {
  if (!GIFT_CHAINS.includes(key)) throw new Error(`Bitrefill takes ${labelList(GIFT_CHAINS)}, not ${isKnownChain(key) ? labelOf(key) : String(key).slice(0, 40)}`);
  return evmChain(key);
};
/** The sign-in chain of the default gift-card chain (Base), under its v0.3 names. */
export const SIWX_CHAIN = GIFT.caip2;
export const SIWX_CHAIN_ID = GIFT.chainId;
/** The latest expiry the kit accepts on a sign-in message. */
export const SIWX_MAX_EXPIRY_MS = 60 * 60 * 1000;
const CLOCK_SKEW_MS = 10 * 60 * 1000;
const HTTP_TIMEOUT_MS = 20_000;
const MAX_BODY_BYTES = 512 * 1024;
const SEARCH_KINDS = { giftcard: "gift-cards", esim: "esims", topup: "topups" };
const FAILED = ["blocked", "denied", "payment_error", "failed", "refunded", "expired", "cancelled", "canceled"];

const sessionFile = () => join(home(), "bitrefill-session.json");
const codesDir = () => join(home(), "giftcards");
export const codesFile = (invoiceId) => join(codesDir(), `${invoiceId}.json`);

function defaults(deps = {}) {
  return {
    ...deps,
    fetchImpl: deps.fetchImpl ?? globalThis.fetch,
    base: deps.base ?? BITREFILL_API,
    chain: deps.chain ?? GIFT.key,
    now: deps.now ?? Date.now,
    sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    // Shared by reference across every call one command makes (each helper re-applies defaults to the same object).
    session: deps.session ?? { resigned: false },
  };
}

// ---------------------------------------------------------------- sign-in (SIWX, EIP-4361)

const isHttpsBitrefill = (u) => {
  try {
    const x = new URL(u);
    return x.protocol === "https:" && x.hostname === BITREFILL_DOMAIN && x.port === "" && !x.username && !x.password;
  } catch {
    return false;
  }
};
const badText = (s) => typeof s !== "string" || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s);

/**
 * Check a sign-in-with-x challenge and build the EIP-4361 message the kit would sign. Throws Refused (rule
 * `siwx_refused`) unless the message is for api.bitrefill.com, Base's chain id, the agent's own address, only Bitrefill's
 * own resources, and a sane expiry. Returns { message, payload } (payload: the fields Bitrefill expects back, without the
 * signature). Pure: no network, no key.
 */
export function checkSiwxChallenge(challenge, { address, now = Date.now(), chain = GIFT.key }) {
  const g = giftChain(chain);
  const SIWX_CHAIN = g.caip2; // this sign-in's chain, not the default's
  const SIWX_CHAIN_ID = g.chainId;
  const problems = [];
  const info = challenge?.info;
  if (!info || typeof info !== "object") throw refuse("siwx_refused", "Bitrefill's sign-in challenge could not be read; nothing was signed");
  const me = getAddress(address); // EIP-55: Bitrefill refuses a lower-case address
  if (info.domain !== BITREFILL_DOMAIN) problems.push(`the message is for ${clean(info.domain ?? "no domain", 80)}, not ${BITREFILL_DOMAIN}`);
  if (typeof info.uri !== "string" || !isHttpsBitrefill(info.uri) || badText(info.uri)) problems.push(`its URI ${clean(info.uri ?? "(none)", 120)} is not on https://${BITREFILL_DOMAIN}`);
  if (info.version !== undefined && String(info.version) !== "1") problems.push(`its version is ${clean(info.version, 20)}, not 1`);
  const chains = challenge.supportedChains ?? info.supportedChains ?? [];
  const base = Array.isArray(chains) && chains.find((c) => c && c.chainId === SIWX_CHAIN && (c.type === undefined || c.type === "eip191"));
  if (!base) problems.push(`it does not offer ${g.label} (${SIWX_CHAIN}) with a personal_sign (eip191) signature`);
  if (info.chainId !== undefined && !(info.chainId === SIWX_CHAIN || String(info.chainId) === String(SIWX_CHAIN_ID))) problems.push(`it names chain ${clean(info.chainId, 40)}, not ${g.label}`);
  if (info.address !== undefined && (typeof info.address !== "string" || info.address.toLowerCase() !== me.toLowerCase())) problems.push("it names an address that is not this agent's");
  if (typeof info.nonce !== "string" || !/^[A-Za-z0-9]{8,128}$/.test(info.nonce)) problems.push("its nonce is not 8 or more letters and digits");
  if (info.statement !== undefined && info.statement !== null && (badText(info.statement) || info.statement.length > 500)) problems.push("its statement is not one plain line");
  const issued = Date.parse(info.issuedAt);
  if (typeof info.issuedAt !== "string" || badText(info.issuedAt) || !Number.isFinite(issued) || Math.abs(issued - now) > CLOCK_SKEW_MS) problems.push("its issue time is missing or not near now");
  const expires = Date.parse(info.expirationTime);
  if (typeof info.expirationTime !== "string" || badText(info.expirationTime) || !Number.isFinite(expires)) problems.push("it has no expiry");
  else if (expires <= now) problems.push("it has already expired");
  else if (expires - now > SIWX_MAX_EXPIRY_MS) problems.push(`it stays valid until ${clean(info.expirationTime, 40)}, more than ${SIWX_MAX_EXPIRY_MS / 60000} minutes from now`);
  if (info.notBefore !== undefined && (typeof info.notBefore !== "string" || badText(info.notBefore) || !Number.isFinite(Date.parse(info.notBefore)))) problems.push("its not-before time is not a date");
  if (info.requestId !== undefined && (typeof info.requestId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(info.requestId))) problems.push("its request id is not plain text");
  const resources = info.resources ?? [];
  if (!Array.isArray(resources) || resources.length > 10) problems.push("its resources are not a short list");
  else for (const r of resources) if (typeof r !== "string" || badText(r) || !isHttpsBitrefill(r)) problems.push(`it lists a resource outside ${BITREFILL_DOMAIN} (${clean(r, 120)})`);
  if (problems.length) throw new Refused([{ rule: "siwx_refused", limit: `an EIP-4361 sign-in for ${BITREFILL_DOMAIN} on ${g.label}, for this agent's address`, observed: clean(problems.join("; "), 400), message: `refused to sign Bitrefill's sign-in message: ${problems.join("; ")}. Nothing was signed.` }]);

  const lines = [`${info.domain} wants you to sign in with your Ethereum account:`, me, ""];
  if (info.statement) lines.push(info.statement, "");
  lines.push(`URI: ${info.uri}`, "Version: 1", `Chain ID: ${SIWX_CHAIN_ID}`, `Nonce: ${info.nonce}`, `Issued At: ${info.issuedAt}`, `Expiration Time: ${info.expirationTime}`);
  if (info.notBefore) lines.push(`Not Before: ${info.notBefore}`);
  if (info.requestId) lines.push(`Request ID: ${info.requestId}`);
  if (resources.length) lines.push("Resources:", ...resources.map((r) => `- ${r}`));
  const message = lines.join("\n");
  // Belt and braces: read the message back the way a verifier would, and check the fields that matter again.
  const p = parseSiweMessage(message);
  if (p.domain !== BITREFILL_DOMAIN || p.address !== me || p.chainId !== SIWX_CHAIN_ID || p.uri !== info.uri || p.nonce !== info.nonce) {
    throw refuse("siwx_refused", "Bitrefill's sign-in message did not read back as the message that was checked; nothing was signed");
  }
  const payload = {
    domain: info.domain,
    address: me,
    ...(info.statement ? { statement: info.statement } : {}),
    uri: info.uri,
    version: "1",
    chainId: SIWX_CHAIN,
    type: "eip191",
    nonce: info.nonce,
    issuedAt: info.issuedAt,
    expirationTime: info.expirationTime,
    ...(info.notBefore ? { notBefore: info.notBefore } : {}),
    ...(info.requestId ? { requestId: info.requestId } : {}),
    resources,
  };
  return { message, payload };
}

/** The sign-in-with-x challenge from a 402: the JSON body's `extensions`, else the PAYMENT-REQUIRED header's. */
function challengeOf(res) {
  const pick = (obj) => {
    const ext = obj?.extensions?.["sign-in-with-x"];
    return ext ? { info: ext.info, supportedChains: ext.supportedChains ?? ext.info?.supportedChains ?? obj.supportedChains } : null;
  };
  let c = pick(res.json);
  if (!c) {
    try {
      c = pick(JSON.parse(Buffer.from(String(res.headers.get("payment-required") ?? ""), "base64").toString("utf8")));
    } catch {
      c = null;
    }
  }
  return c;
}

// ---------------------------------------------------------------- HTTP

/** One request to Bitrefill. Never throws with the body in the message. Returns { status, json, headers }. */
async function request(d, method, path, { body, token, siwx } = {}) {
  const headers = { "user-agent": userAgent(), accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers["x-access-token"] = token;
  if (siwx) headers["sign-in-with-x"] = siwx;
  let res;
  try {
    res = await d.fetchImpl(`${d.base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  } catch (err) {
    throw new Error(`Bitrefill did not answer (${err.name === "TimeoutError" ? `timed out after ${HTTP_TIMEOUT_MS / 1000} s` : clean(err.message, 120)})`);
  }
  let json = null;
  try {
    const text = await res.text();
    if (text.length <= MAX_BODY_BYTES) json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, headers: res.headers };
}

/** Bitrefill's own error code or message, short and cleaned, for an error line (never the body). */
const reasonOf = (r) => {
  const e = r.json?.error ?? r.json?.code ?? r.json?.message;
  return typeof e === "string" ? `: ${clean(e, 120)}` : "";
};

function loadSession(address, now, chain = GIFT.key) {
  const s = readJson(sessionFile());
  // A token is for the address AND the chain it was signed in on (a session saved by v0.3 has no chain: it was Base).
  if (!s || typeof s.token !== "string" || s.address !== address || (s.chain ?? GIFT.key) !== chain) return null;
  return Date.parse(s.expires_at) - now > 2 * 60 * 1000 ? s.token : null;
}
function clearSession() {
  try {
    fs.rmSync(sessionFile(), { force: true });
  } catch {
    /* already gone */
  }
}

/**
 * A Bitrefill access token for the agent's Base address: the saved one while it is valid, else a new sign-in. Throws
 * Refused when the challenge is not one the kit signs, Error when Bitrefill does not answer as documented.
 */
export async function signIn(deps = {}, { fresh = false } = {}) {
  const d = defaults(deps);
  const login = await accountMessageSigner({ signer: d.signer, account: d.account }); // the kit's own wallet unless one is handed in
  const address = getAddress(login.address);
  d.session.address = address; // who is signed in: the payment must be this wallet's (buyGiftcard)
  const g = giftChain(d.chain);
  if (!fresh) {
    const t = loadSession(address, d.now(), g.key);
    if (t) return t;
  }
  // Searching, a card's detail and `giftcard status` reach this with no reserve() before it: nothing signs in unless the seal
  // names this folder's own wallet. The signature is the wallet in use (login.address above).
  const wrong = walletNotSealed();
  if (wrong.length) throw new Refused(wrong);
  assertNotStopped(); // a saved token above keeps reads working while the kit is stopped; a new signature is refused
  const first = await request(d, "POST", "/x402/connect", { body: {} });
  if (first.status !== 402) throw new Error(`Bitrefill's sign-in answered HTTP ${first.status} instead of asking for a signature${reasonOf(first)}; nothing was signed`);
  const challenge = challengeOf(first);
  if (!challenge) throw refuse("siwx_refused", "Bitrefill's sign-in did not include a sign-in-with-x challenge; nothing was signed");
  const { message, payload } = checkSiwxChallenge(challenge, { address, now: d.now(), chain: g.key });
  // An EIP-4361 sign-in that passed every check above. The signer looks at the owner's stop itself just before it signs.
  const signature = await login.sign(message, { purpose: "bitrefill_login", expect: { recipient: BITREFILL_DOMAIN } });
  const header = Buffer.from(JSON.stringify({ ...payload, signature }), "utf8").toString("base64");
  assertNotStoppedBeforeSending("The sign-in message for Bitrefill", { counted: false });
  const second = await request(d, "POST", "/x402/connect", { body: {}, siwx: header });
  const token = second.json?.token;
  const ttl = Number(second.json?.expires_in);
  if (second.status !== 200 || typeof token !== "string" || !/^[A-Za-z0-9._~+/=-]{10,8192}$/.test(token)) {
    throw new Error(`Bitrefill did not accept the sign-in (HTTP ${second.status}${reasonOf(second)}); nothing was paid`);
  }
  const expiresAt = new Date(d.now() + (Number.isFinite(ttl) && ttl > 0 ? Math.min(ttl, 24 * 3600) : 3600) * 1000).toISOString();
  writePrivate(sessionFile(), JSON.stringify({ service: "bitrefill", address, chain: g.key, token, expires_at: expiresAt }, null, 2) + "\n", { atomic: true });
  // The signature is in the ledger as an event (what was signed in to, and until when); the token never is.
  record({ kind: "signin", status: "signed_in", service: "bitrefill", domain: BITREFILL_DOMAIN, chain_id: g.caip2, chain: g.key, address, message_expires_at: payload.expirationTime, session_expires_at: expiresAt });
  return token;
}

/**
 * An authenticated request. A token Bitrefill no longer takes is replaced by a fresh sign-in, at most ONCE per command
 * (`d.session` is shared by every call one command makes), so a server that keeps refusing cannot make the kit sign again
 * and again.
 */
async function authed(d, method, path, opts = {}) {
  let token = await signIn(d);
  let r = await request(d, method, path, { ...opts, token });
  if (r.status === 401 || r.status === 402 || r.status === 403) {
    if (d.session.resigned) throw new Error(`Bitrefill refused the sign-in token again (HTTP ${r.status}); the kit signs in at most once more per command, so it stopped. Nothing more was signed`);
    d.session.resigned = true;
    clearSession();
    token = await signIn(d, { fresh: true });
    r = await request(d, method, path, { ...opts, token });
  }
  if (r.status === 401 || r.status === 403) throw new Error(`Bitrefill refused a fresh sign-in token (HTTP ${r.status}); the kit signs in at most once more per command, so it stopped. Nothing more was signed`);
  if (r.status === 402) throw new Error(`Bitrefill asked to be paid for ${path.split("?")[0]} even after signing in; nothing was paid`);
  return { ...r, token };
}

// ---------------------------------------------------------------- catalogue

const slugOk = (s) => typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(s);

/** Search Bitrefill's catalogue. `kind`: giftcard (default), esim or topup. Read-only; nothing is paid. */
export async function searchProducts(q, { country, kind = "giftcard" } = {}, deps = {}) {
  const d = defaults(deps);
  if (!SEARCH_KINDS[kind]) throw new Error("--kind must be giftcard, esim or topup");
  if (typeof q !== "string" || !q.trim() || q.length > 100) throw new Error("search needs a few words, like `amazon` or `steam`");
  if (country !== undefined && !/^[A-Za-z]{2}$/.test(country)) throw new Error("--country must be a two-letter country code, like US");
  const qs = new URLSearchParams({ q: q.trim(), ...(country ? { country: country.toUpperCase() } : {}) });
  const r = await authed(d, "GET", `/x402/${SEARCH_KINDS[kind]}/search?${qs}`);
  if (r.status !== 200 || !Array.isArray(r.json?.products)) throw new Error(`Bitrefill's search answered HTTP ${r.status}${reasonOf(r)}`);
  return r.json.products.slice(0, 25).filter((p) => p && slugOk(p.slug)).map((p) => ({
    slug: p.slug,
    name: clean(p.name ?? p.slug, 80),
    country: typeof p.country === "string" ? clean(p.country, 10) : null,
    in_stock: p.in_stock !== false,
    recipient_type: typeof p.recipient_type === "string" ? clean(p.recipient_type, 30) : null,
  }));
}

/** One product's packages (the exact values on offer). */
export async function productDetail(slug, deps = {}) {
  const d = defaults(deps);
  if (!slugOk(slug)) throw new Error(`"${clean(slug, 60)}" is not a Bitrefill product id (use the id from \`giftcard search\`)`);
  const r = await authed(d, "GET", `/x402/products/detail?${new URLSearchParams({ slug })}`);
  if (r.status !== 200 || !r.json || !Array.isArray(r.json.packages)) throw new Error(`Bitrefill has no product "${clean(slug, 60)}" (HTTP ${r.status}${reasonOf(r)})`);
  return detailOf(r.json, slug);
}

function detailOf(j, slug) {
  return {
    id: slugOk(j.id) ? j.id : slug,
    name: clean(j.name ?? slug, 80),
    in_stock: j.in_stock !== false,
    recipient_required: j.recipient_required === true,
    currency: typeof j.currency === "string" ? clean(j.currency, 10) : null,
    packages: j.packages.filter((p) => p && (typeof p.package_value === "string" || typeof p.package_value === "number")).map((p) => ({ value: String(p.package_value), currency: typeof p.package_currency === "string" ? clean(p.package_currency, 10) : null })),
  };
}

/** Create an invoice: Bitrefill's price for one package, held for a few minutes. */
export async function createInvoice({ product, value, refill }, deps = {}) {
  const d = defaults(deps);
  const item = { product_id: product, package_value: value, ...(refill ? { refill_input: refill } : {}) };
  const r = await authed(d, "POST", "/x402/invoice/create", { body: { items: [item] } });
  const j = r.json ?? {};
  if (r.status !== 200 && r.status !== 201) throw new Error(`Bitrefill could not create the invoice (HTTP ${r.status}${reasonOf(r)}); nothing was paid`);
  if (typeof j.invoice_id !== "string" || !/^[A-Za-z0-9_-]{6,100}$/.test(j.invoice_id)) throw new Error("Bitrefill's invoice has no usable id; nothing was paid");
  // The price, read in explicit units. The x402 terms Bitrefill will charge (an unpaid ask: nothing is signed) are the
  // authority, in USDC base units; the invoice's own fields must agree with them. Live 2026-10-10: `price_usdc` came as
  // base units ("5250000" for a $5.25 card), and reading it as dollars made the limits see $5,250,000.
  const terms = await invoiceTerms(j.invoice_id, r.token, d);
  const price = invoicePrice(j, terms?.units ?? null);
  const minutes = Number(j.expires_in_minutes);
  return {
    invoice_id: j.invoice_id,
    units: price.units, // USDC base units (6 decimals): what is signed
    usd: price.usd, // the same amount in dollars: what the limits, the card and the payment cap use
    price_usdc: price.text, // the same amount as a decimal string, for display
    price_form: price.form,
    terms_pay_to: terms?.pay_to ?? null,
    price_usd: typeof j.price_usd === "number" || typeof j.price_usd === "string" ? clean(j.price_usd, 30) : null,
    expires_at: new Date(d.now() + (Number.isFinite(minutes) && minutes > 0 ? Math.min(minutes, 60) : 15) * 60_000).toISOString(),
    token: r.token,
  };
}

const USDC = GIFT.stables.USDC;
const USDC_UNIT = 10n ** BigInt(USDC.decimals);
const unitsText = (u) => unitsToText(u, USDC.decimals);

/**
 * Bitrefill's invoice price as { units (USDC base units, bigint), usd (dollars, number), text (decimal string), form }.
 * `price_usdc` has been seen as base units ("5250000") and is documented as an amount; a decimal ("5.25") is read as
 * dollars, a whole number is ambiguous and is settled by `termsUnits` (the x402 amount, base units, the authority) or,
 * without terms, by `price_usd`. Anything that cannot be settled, or that disagrees, is refused: nothing is guessed.
 */
export function invoicePrice(j, termsUnits = null) {
  const raw = j?.price_usdc;
  const usdHint = Number(j?.price_usd);
  const hint = Number.isFinite(usdHint) && usdHint > 0 ? usdHint : null;
  const s = typeof raw === "number" && Number.isFinite(raw) ? (Number.isInteger(raw) ? String(raw) : raw.toFixed(6)) : typeof raw === "string" ? raw.trim() : "";
  const cands = [];
  if (/^\d+\.\d+$/.test(s)) {
    try {
      cands.push({ units: usdcUnits(s.replace(new RegExp(`(\\.\\d{${USDC.decimals}})\\d+$`), "$1"), USDC.decimals), form: "usdc_decimal" });
    } catch {
      /* not a USDC amount */
    }
  } else if (/^[1-9]\d{0,15}$/.test(s)) {
    cands.push({ units: BigInt(s), form: "usdc_base_units" }, { units: BigInt(s) * USDC_UNIT, form: "usdc_whole" });
  }
  const near = (c, usd, pct) => Math.abs(unitsToUsd(c.units, USDC.decimals) - usd) <= usd * pct;
  let pick = null;
  if (termsUnits !== null && termsUnits !== undefined) {
    pick = cands.find((c) => c.units === termsUnits) ?? null;
    // The invoice may round; within 1% of the terms it is the same price, and the terms (what is signed) win.
    if (!pick && cands.some((c) => near(c, unitsToUsd(termsUnits, USDC.decimals), 0.01))) pick = { units: termsUnits, form: "x402_terms" };
    if (!pick && !cands.length && hint !== null && Math.abs(unitsToUsd(termsUnits, USDC.decimals) - hint) <= hint * 0.05) pick = { units: termsUnits, form: "x402_terms" };
    if (!pick) throw refuse("giftcard_price_unclear", `Bitrefill's invoice price (${clean(String(raw ?? "none"), 30)}) does not match the ${unitsText(termsUnits)} USDC its payment terms ask; nothing was paid`);
    pick = { ...pick, units: termsUnits };
  } else if (cands.length === 1 && (hint === null || near(cands[0], hint, 0.05))) {
    pick = cands[0];
  } else if (hint !== null) {
    pick = cands.find((c) => near(c, hint, 0.05)) ?? null;
  }
  if (!pick) throw refuse("giftcard_price_unclear", `Bitrefill's invoice price (${clean(String(raw ?? "none"), 30)}${hint !== null ? `, $${hint}` : ""}) cannot be read as one USDC amount; nothing was paid`);
  if (!(pick.units > 0n)) throw refuse("giftcard_price_unclear", "Bitrefill's invoice price is zero; nothing was paid");
  // A price that disagrees with Bitrefill's own USD figure by more than 5% is not trusted either.
  if (hint !== null && !near(pick, hint, 0.05)) throw refuse("giftcard_price_unclear", `Bitrefill's invoice says ${unitsText(pick.units)} USDC and $${hint}; they disagree, so nothing was paid`);
  return { units: pick.units, usd: unitsToUsd(pick.units, USDC.decimals), text: unitsText(pick.units), form: pick.form };
}

/**
 * What Bitrefill's x402 terms for this invoice ask, read with one UNPAID request (no payment header: nothing is signed,
 * nothing is reserved). Returns { units (USDC base units on Base), pay_to } or null when the terms cannot be read.
 */
export async function invoiceTerms(invoiceId, token, d) {
  let r;
  try {
    r = await request(d, "POST", "/x402/invoice/pay", { body: { invoice_id: invoiceId }, token });
  } catch {
    return null;
  }
  if (r.status !== 402) return null;
  let req = null;
  try {
    const h = r.headers.get("payment-required");
    req = h ? JSON.parse(Buffer.from(h, "base64").toString("utf8")) : r.json;
  } catch {
    req = r.json;
  }
  const offers = Array.isArray(req?.accepts) ? req.accepts : [];
  // The offer on the chain this command pays on, in that chain's Circle USDC (not the bridged USDC.e, not another chain's).
  const g = giftChain(d.chain ?? GIFT.key);
  const base = offers.find((o) => o && o.scheme === "exact" && (o.network === g.x402.caip2 || o.network === g.x402.v1Name) && String(o.asset).toLowerCase() === g.stables.USDC.address.toLowerCase());
  const amount = String(base?.amount ?? base?.maxAmountRequired ?? "");
  if (!/^[1-9]\d{0,15}$/.test(amount)) return null;
  return { units: BigInt(amount), pay_to: typeof base.payTo === "string" ? base.payTo : null };
}

// ---------------------------------------------------------------- delivery and codes

/** The redemption details in a status answer, as plain one-line strings. Secret: never logged. */
export function codesOf(json) {
  const orders = json?.redemption_info?.orders ?? json?.orders ?? [];
  const out = [];
  for (const o of Array.isArray(orders) ? orders : []) {
    const ri = o?.redemption_info ?? o;
    if (!ri || typeof ri !== "object") continue;
    const one = {};
    for (const k of ["code", "pin", "link"]) if (typeof ri[k] === "string" && ri[k].trim()) one[k] = clean(ri[k], 500);
    if (ri.extra_fields && typeof ri.extra_fields === "object") {
      const extra = Object.entries(ri.extra_fields).filter(([, v]) => typeof v === "string" && v.trim()).map(([k, v]) => `${clean(k, 40)} ${clean(v, 300)}`);
      if (extra.length) one.extra = extra.join(", ");
    }
    if (Object.keys(one).length) out.push(one);
  }
  return out;
}

/** The one labelled line the codes are printed on. */
export function codesLine(codes) {
  const parts = codes.map((c) => [c.code && `code ${c.code}`, c.pin && `PIN ${c.pin}`, c.link && `link ${c.link}`, c.extra].filter(Boolean).join(", "));
  return `GIFT CARD CODE (secret: for the owner only; never post, log or share it): ${parts.join(" | ")}`;
}

/** Keep the codes in a file only the agent's user can read. Returns the path. */
export function saveCodes(invoiceId, product, codes) {
  ensureHome();
  fs.mkdirSync(codesDir(), { recursive: true, mode: 0o700 });
  fs.chmodSync(codesDir(), 0o700);
  const path = codesFile(invoiceId);
  writePrivate(path, JSON.stringify({ invoice_id: invoiceId, product, saved_at: new Date().toISOString(), codes }, null, 2) + "\n", { atomic: true });
  return path;
}

/** The saved codes for an invoice, or null. */
export function savedCodes(invoiceId) {
  return /^[A-Za-z0-9_-]{6,100}$/.test(String(invoiceId)) ? readJson(codesFile(invoiceId))?.codes ?? null : null;
}

/**
 * One status read. Returns { state: "delivered" | "failed" | "pending", invoice_status, delivery_status, codes }. On a
 * failed read it is "pending" with a reason that never carries the body.
 */
export async function invoiceStatus(invoiceId, deps = {}) {
  const d = defaults(deps);
  if (!/^[A-Za-z0-9_-]{6,100}$/.test(String(invoiceId))) throw new Error("that is not a Bitrefill invoice id");
  let r;
  try {
    r = await authed(d, "GET", `/x402/invoice/status?${new URLSearchParams({ invoice_id: invoiceId })}`);
  } catch (err) {
    return { state: "pending", invoice_status: null, delivery_status: null, codes: [], reason: clean(err.message, 200) };
  }
  if (r.status !== 200 || !r.json) return { state: "pending", invoice_status: null, delivery_status: null, codes: [], reason: `Bitrefill's status answered HTTP ${r.status}` };
  const inv = typeof (r.json.invoice_status ?? r.json.status) === "string" ? clean(r.json.invoice_status ?? r.json.status, 40) : null;
  const del = typeof r.json.delivery_status === "string" ? clean(r.json.delivery_status, 40) : null;
  const codes = codesOf(r.json);
  if (del === "all_delivered") return { state: "delivered", invoice_status: inv, delivery_status: del, codes };
  if (FAILED.includes(String(inv).toLowerCase()) || ["failed", "partially_failed", "partially_delivered_failed"].includes(String(del).toLowerCase())) {
    return { state: "failed", invoice_status: inv, delivery_status: del, codes };
  }
  return { state: "pending", invoice_status: inv, delivery_status: del, codes };
}

/** The longest a purchase waits for delivery before it reports "paid, not delivered yet". */
export const DELIVERY_DEADLINE_MS = 4 * 60 * 1000;

/** Poll until delivered or failed, within an overall deadline (`waitMs`, at most DELIVERY_DEADLINE_MS; 0 = one read). */
export async function waitForDelivery(invoiceId, deps = {}) {
  const d = defaults(deps);
  const pollMs = d.pollMs ?? 3000;
  const deadline = d.now() + Math.min(Math.max(0, d.waitMs ?? DELIVERY_DEADLINE_MS), DELIVERY_DEADLINE_MS);
  let last = null;
  for (let i = 0; i < (d.maxPolls ?? Infinity); i++) {
    if (i > 0) {
      if (d.now() + pollMs > deadline) break;
      await d.sleep(pollMs);
    }
    last = await invoiceStatus(invoiceId, d);
    if (last.state !== "pending") return last;
  }
  return last;
}

// ---------------------------------------------------------------- buy

/**
 * Gift cards are paid on Base, Arbitrum and Polygon (GIFT_CHAINS). An agent that works on none of them (Solana only, BNB Chain only)
 * gets a plain explanation (exit 3), and is pointed at the Base bot: it is never offered cards on its own chain.
 */
function noGiftcardChain(chains) {
  return refuse(
    "giftcards_base_only",
    `gift cards, eSIMs and top-ups are paid in USDC on ${labelList(GIFT_CHAINS)}, and this agent works on ${labelList(chains)} only. Nothing was bought. Gift cards are available through the Sato Base Bot.`,
    GIFT_CHAINS,
    chains,
  );
}
export function assertBaseAgent(policy = loadPolicy()) {
  if (policy && Array.isArray(policy.chains) && !policy.chains.some((c) => GIFT_CHAINS.includes(c))) throw noGiftcardChain(policy.chains);
}

/**
 * The chain a gift-card command runs on. `--chain` when given (it must be one Bitrefill takes); else the owner's one gift-card
 * chain; a bot that works on two of them must say which (a sign-in and a payment are for ONE chain); no policy at all reads as Base,
 * as in v0.3. Throws Refused (exit 3) / Error.
 */
export function giftcardChain(requested, policy = loadPolicy()) {
  const chains = policy && Array.isArray(policy.chains) ? policy.chains : null;
  const wanted = requested === undefined || requested === null ? undefined : String(requested).toLowerCase();
  if (wanted !== undefined) {
    if (!isKnownChain(wanted)) throw new Error(`--chain must be ${orList(GIFT_CHAINS)}`);
    if (!GIFT_CHAINS.includes(wanted)) throw refuse("giftcards_not_on_chain", `Bitrefill takes ${labelList(GIFT_CHAINS)}, not ${labelOf(wanted)}. Gift cards are available through the Sato Base Bot.`, GIFT_CHAINS, wanted);
    // The owner's chains rule here too, before any sign-in: `--chain polygon` on an agent set to Base only signs nothing, asks
    // Bitrefill nothing, and says why. (No chains chosen: every chain is open, and the default is Base.)
    if (chains && !chains.includes(wanted)) throw refuse("chain_not_allowed", `this agent is set to work on ${chains.join(" and ")} only. ${limitHelp("chains")}`, chains, wanted);
    return wanted;
  }
  if (!chains) return GIFT.key;
  const usable = chains.filter((c) => GIFT_CHAINS.includes(c));
  if (usable.length === 1) return usable[0];
  if (usable.length > 1) throw new Error(`this agent may buy gift cards on ${labelList(usable)}: say which with --chain ${usable.join("|")}`);
  throw noGiftcardChain(chains);
}

/**
 * The dry run that does nothing outside this computer (`giftcard buy --dry-run` over MCP): no sign-in, no invoice, no
 * signature, no file written. Bitrefill answers a product read only to a signed-in wallet, so it reads one with a session
 * that is already saved and still valid, and says so when there is none. Bitrefill sets the USDC price in an invoice, so
 * that price is unknown here (null, never 0).
 */
async function previewGiftcard({ product, value, chain }, d) {
  let detail = null;
  const address = sealedWallet()?.evm;
  const token = address ? loadSession(getAddress(address), d.now(), chain) : null;
  if (token) {
    try {
      const r = await request(d, "GET", `/x402/products/detail?${new URLSearchParams({ slug: product })}`, { token });
      if (r.status === 404) throw new Refused([{ rule: "no_such_product", limit: null, observed: clean(product, 60), message: `Bitrefill has no product "${clean(product, 60)}"` }]);
      if (r.status === 200 && Array.isArray(r.json?.packages)) detail = detailOf(r.json, product);
    } catch (e) {
      if (e instanceof Refused) throw e;
    }
  }
  const pkg = detail?.packages.find((p) => p.value === value) ?? null;
  if (detail && !pkg) throw new Error(`${detail.name} has no package of ${value}; it offers ${detail.packages.map((p) => p.value).join(", ") || "none right now"}`);
  if (detail && !detail.in_stock) throw refuse("out_of_stock", `${detail.name} is out of stock at Bitrefill right now; nothing was bought`);
  const currency = pkg?.currency ?? detail?.currency ?? null;
  return {
    dry_run: true,
    invoice_made: false,
    label: detail ? "price read, no invoice made" : "no price read, no invoice made",
    product: detail?.id ?? product,
    name: detail?.name ?? null,
    value,
    value_currency: currency,
    price_usdc: null,
    pay_to: BITREFILL_PAY_TO,
    chain,
    sato_fee: "none on gift cards",
    note: [
      detail ? `The package is ${value}${currency ? ` ${currency}` : ""} at Bitrefill.` : "The product was not read: Bitrefill answers only a signed-in wallet, this dry run does not sign in, and there is no saved session that works.",
      "Bitrefill sets the USDC price in an invoice, so it is unknown until you execute; the owner's limits, and a max_price given over MCP, are checked against that price before anything is paid.",
    ].join(" "),
  };
}

/**
 * Buy one package of one product. Returns the outcome; the caller prints it (and the codes, on one line, last).
 * `refill`: the phone number or account a top-up goes to (only where Bitrefill says the product needs one).
 * `chain`: which of Bitrefill's chains to sign in on and pay on (see giftcardChain).
 * deps: fetchImpl, base, signer or account (signs in AND pays), now, sleep, pollMs, maxPolls, payImpl (tests).
 */
export async function buyGiftcard({ product, value, refill, approve, dryRun = false, priceOnly = false, chain: requested }, deps = {}) {
  const policy = loadPolicy();
  const chain = giftcardChain(requested ?? deps.chain, policy); // a Solana-only agent gets the plain reason, not a chain refusal
  const d = defaults({ ...deps, chain });
  const g = giftChain(chain);
  checkLimits({ usd: undefined, chain }, policy); // limits and chains first, before any network
  if (!slugOk(product)) throw new Error(`"${clean(product, 60)}" is not a Bitrefill product id (use the id from \`giftcard search\`)`);
  if (typeof value !== "string" || !/^\d+(\.\d+)?$/.test(value)) throw new Error("--value must be one of the product's package values, like 25");
  if (refill !== undefined && (badText(refill) || refill.length > 100)) throw new Error("--refill must be one plain line");
  // What a preview over MCP bound (src/preview.js): the product, the face value, the top-up number (keyed hash) and the chain. No
  // price: the store sets it in the invoice, where max_price and the limits hold it.
  holdPreview({ eq: { cmd: "giftcard", chain, product, value, refill: refill ? localHmac(refill) : null, pay_to: BITREFILL_PAY_TO } }, { dryRun });
  if (dryRun && priceOnly) return previewGiftcard({ product, value, chain }, d);

  const detail = await productDetail(product, d);
  const pkg = detail.packages.find((p) => p.value === value);
  if (!pkg) throw new Error(`${detail.name} has no package of ${value}; it offers ${detail.packages.map((p) => p.value).join(", ") || "none right now"}`);
  if (!detail.in_stock) throw refuse("out_of_stock", `${detail.name} is out of stock at Bitrefill right now; nothing was bought`);
  if (detail.recipient_required && !refill) throw new Error(`${detail.name} needs the phone number or account it goes to: add --refill <it>`);

  const inv = await createInvoice({ product: detail.id, value: pkg.value, refill: detail.recipient_required ? refill : undefined }, d);
  if (inv.terms_pay_to && inv.terms_pay_to.toLowerCase() !== BITREFILL_PAY_TO.toLowerCase()) {
    throw refuse("payee_changed", `Bitrefill's payment terms name ${clean(inv.terms_pay_to, 60)}, not its known payee ${BITREFILL_PAY_TO}; nothing was paid`, BITREFILL_PAY_TO, clean(inv.terms_pay_to, 60));
  }
  // Dollars, never base units: inv.usd is what the limits see.
  checkLimits({ usd: inv.usd, chain, to: BITREFILL_PAY_TO }, policy);
  const currency = pkg.currency ?? detail.currency ?? "";
  const card = [
    `Gift card: ${detail.name} (${detail.id}), value ${pkg.value}${currency ? ` ${currency}` : ""}${detail.recipient_required ? " (goes to the number or account given)" : ""}`,
    `Price: ${inv.price_usdc} USDC on ${g.label}, paid to Bitrefill (${BITREFILL_PAY_TO}). No Sato Hub fee.`,
    `Price held until ${inv.expires_at.replace(/\.\d+Z$/, "Z")} (invoice ${inv.invoice_id}).`,
    "The code is shown to you once Bitrefill delivers it, and kept in a private file on this computer.",
  ];
  // The owner approves this product, value and price, paid to this payee. The price is bound in USDC base units, so "25.5"
  // and "25.50" are the same price; a new run that gets another price asks again. A top-up's number is bound by a keyed
  // hash (src/settings.js localHmac): the intent is written to the ledger, and a plain hash of a phone number is guessable.
  const intent = { cmd: "giftcard", chain, product: detail.id, value: pkg.value, price_units: inv.units.toString(), pay_to: BITREFILL_PAY_TO, ...(refill ? { refill_hmac: localHmac(refill) } : {}) };
  if (dryRun) return { dry_run: true, card, invoice_id: inv.invoice_id, price_usdc: inv.price_usdc, usd: inv.usd, expires_at: inv.expires_at, product: detail.id, value: pkg.value };
  await purchaseGate(intent, { approve, card }, policy);

  // The wallet that pays is the wallet that signed in: a program's own signer (d.signer) does both, and a wallet choice
  // changed since the sign-in is refused before anything is reserved or signed. The adapter checked here is the one that pays.
  const payer = await evmAccountAdapter({ given: d.signer, account: d.account });
  if (getAddress(payer.address) !== d.session.address) {
    throw refuse("wallet_changed", `the wallet that signed in to Bitrefill (${d.session.address}) is not the one that would pay (${getAddress(payer.address)}), so nothing was paid. Run the command again.`, d.session.address, getAddress(payer.address));
  }
  // Paid through the kit's own x402 payer: the price is bound to the invoice and the payee pinned. The access token goes
  // in its own header (Bitrefill's), never in the ledger.
  const r = await (d.payImpl ?? pay)(`${d.base}/x402/invoice/pay`, {
    chain,
    method: "POST",
    body: JSON.stringify({ invoice_id: inv.invoice_id }),
    headers: { "content-type": "application/json", "x-access-token": inv.token },
    maxUsd: inv.usd,
    payTo: BITREFILL_PAY_TO,
    // Bitrefill asks for a 1800 s authorization; allowed here only because the price and the payee above are both bound.
    authWindowS: GIFTCARD_AUTH_WINDOW_S,
    tag: { purchase: "giftcard", invoice_id: inv.invoice_id, product: detail.id },
    adapter: payer.adapter,
    ...(d.fetchImpl ? { fetchImpl: d.fetchImpl } : {}),
  });
  if (!r.signed) throw new Error(`Bitrefill did not ask for payment of invoice ${inv.invoice_id} (HTTP ${r.status}); nothing was paid`);

  // From here on a payment is signed. Nothing below may throw: an error here would end the command as a plain failure
  // (exit 1), and a bot could buy the card again. Every problem is reported in the result instead (the CLI exits 4
  // unless the code is in hand).
  let st;
  try {
    st = await waitForDelivery(inv.invoice_id, d);
  } catch (err) {
    st = { state: "pending", invoice_status: null, delivery_status: null, codes: [], reason: clean(err.message, 200) };
  }
  st = st ?? { state: "pending", invoice_status: null, delivery_status: null, codes: [] };
  let codesPath = null;
  let saveError = null;
  if (st.state === "delivered" && st.codes.length) {
    try {
      codesPath = saveCodes(inv.invoice_id, detail.id, st.codes);
    } catch (err) {
      // The code is still printed to the owner; only the private copy is missing. The message never holds the code.
      saveError = clean(err.code ?? err.message, 120);
    }
  }
  try {
    if (st.state === "delivered") record({ kind: "giftcard", status: "delivered", invoice_id: inv.invoice_id, product: detail.id, codes_saved: Boolean(codesPath) });
    else if (st.state === "failed") record({ kind: "giftcard", status: "failed", invoice_id: inv.invoice_id, product: detail.id, invoice_status: st.invoice_status, delivery_status: st.delivery_status });
  } catch {
    /* the payment itself is already in the ledger; a lost note about delivery must not end the command */
  }
  return { card, chain, invoice_id: inv.invoice_id, product: detail.id, value: pkg.value, price_usdc: inv.price_usdc, payment: r, delivery: st, codes_path: codesPath, codes_save_error: saveError };
}
