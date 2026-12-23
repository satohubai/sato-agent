// An x402 payment after it was signed: was the money moved, and did the service answer? Two facts, never one read from the other.
//
//   PAYMENT   not_signed    nothing was signed for it
//             unknown       signed, and nobody knows yet whether it settled
//             settled       the server's receipt says so, or the chain does (payment_basis says which: only the chain is proof)
//             not_settled   the chain proves it never moved and never can
//   DELIVERY  awaiting      no answer has arrived
//             delivered     an HTTP 2xx answer arrived whole: the service answered. The kit does not judge what is in it
//             failed        an answer arrived without it (another HTTP status, or it broke off halfway)
//             unknown       not known here: a gift card has its own delivery check (`giftcard status`)
//             null          nothing was paid, so nothing is due
//
// ONE REQUEST, ONE PAYMENT. The ledger keeps a keyed digest of the request (method, address without its #fragment, body), so a second
// `pay` for it is refused before anything is signed while the first is open, or is settled and not delivered. The payee is left out on
// purpose: some servers name a new address on every ask, and the second payment would then go through. The headers are left out too: a
// new API key does not make it another purchase.
//
// WHEN THE LOCAL KEY WAS LOST OR REPLACED, every digest comes out different, and "different digest" no longer means "different request".
// So each row also keeps a short id of the key it was made with (key_hmac). A row of another key is matched by its link alone (`unsure`):
// it is in the way like any other, the refusal says that the kit cannot tell, and `--collect` never sends a payment on that match. It is
// in the way until the chain proves that it can never settle, its answer arrived, or the owner gives it up.
//
// WHAT IS KEPT to ask again without signing again. One file per payment, <home>/x402-unfinished/<ledger id>.json (0600, in a 0700
// folder): the name of the payment header and its value, and nothing else. The value is the signed payment. Whoever holds it can settle
// that one payment, to that one payee, until it expires; it can never be used twice. The address, body and headers of the request can
// carry secrets and are not kept: `--collect` takes them again, and digests in the ledger show that they are the same.
// The file is deleted when the answer arrived whole, when the payment is proven unable to settle, when the owner gives it up, or after
// KEEP_MS (by the next `pay` or `reconcile`).

import fs from "node:fs";
import { join } from "node:path";
import { localHmac, localKeyId } from "./settings.js";
import { ensureHome, home, writePrivate } from "./store.js";
import { isKnownChain, labelOf } from "./chains.js";
import { clean } from "./text.js";
import { COLLECT_HINT } from "./errors.js";

/** A reservation younger than this can belong to a run that is still at work. `pay` sends nothing after half of it (src/x402.js). */
export const IN_FLIGHT_MS = 10 * 60 * 1000;
/** A row of a kit that wrote no digest is matched by its address alone, and only while the longest authorization that kit signed can be open. */
const OLD_ROW_MS = 30 * 60 * 1000;
/** How long a signed payment is kept for an answer that has not arrived. */
export const KEEP_DAYS = 7;
const KEEP_MS = KEEP_DAYS * 24 * 60 * 60 * 1000;
export const DUPLICATE_RULE = "duplicate_request";
/** An open payment can be given up by the owner only after this long: by then no authorization this kit signs can still be used. */
const OPEN_GIVE_UP_MS = 30 * 60 * 1000;

/** Released by the owner with `holds clear`, and nothing has proven what became of it since: not the same as not paid. */
const releasedUnproven = (r) => r.status === "failed" && r.released_with === "holds clear" && r.reconciled !== true;

/**
 * Until when the signed payment of these ledger lines may still be used (ms), or null when it no longer can, or was never handed
 * out. The age rule of `--give-up` (no authorization this kit signs outlasts it), and the recorded expiry when that is later.
 */
export function redeemableUntil(lines, now = Date.now()) {
  if (lines.at(-1)?.status === "signed_not_sent") return null;
  const signed = lines.find((l) => l.status === "signed") ?? lines[0];
  const until = Math.max(Date.parse(signed.ts) + OPEN_GIVE_UP_MS, ...lines.map((l) => (Number.isSafeInteger(l.auth_valid_before) ? l.auth_valid_before * 1000 : 0)));
  return now < until ? until : null;
}

// ---------------------------------------------------------------- the two facts

const OPEN = ["signed", "signed_unconfirmed", "signed_unsettled"];
const is2xx = (n) => n >= 200 && n < 300;

/**
 * The facts of one merged x402 row. The first four fields are older than the other two and keep their meaning: `service_delivered` is
 * only whether the last HTTP status was 2xx. `payment` and `delivery` are the states above.
 */
export function x402Facts(r) {
  const settled = r.status === "confirmed" ? true : r.status === "failed" && !releasedUnproven(r) ? false : null;
  const http = Number.isInteger(r.http_status) ? r.http_status : null;
  const basis = settled === null ? null : r.reconciled === true ? "the chain" : settled ? "the server's receipt" : "nothing was signed";
  return {
    payment_settled: settled,
    payment_basis: basis,
    service_delivered: http === null ? null : is2xx(http),
    service_basis: http === null ? null : `HTTP ${http}`,
    payment: settled ? "settled" : settled === null ? "unknown" : r.reconciled === true ? "not_settled" : "not_signed",
    delivery: deliveryOf(r),
  };
}

function deliveryOf(r) {
  if (releasedUnproven(r)) return "unknown";
  if (r.status === "failed" || r.status === "signed_not_sent") return null;
  if (r.purchase) return "unknown";
  if (r.delivery) return r.delivery;
  // A row without it is from an older kit, which read the body right after this status. This kit writes `unknown` with a 2xx status and
  // the outcome once the answer has been read, so a run that is cut off in between never counts as delivered.
  if (Number.isInteger(r.http_status)) return is2xx(r.http_status) ? "delivered" : "failed";
  return r.status === "submitted" ? "unknown" : "awaiting";
}

const PAYMENT_TEXT = {
  settled: (r, f) => `settled (${f.payment_basis})`,
  not_settled: () => "proven not settled (the chain)",
  not_signed: () => "not signed",
  unknown: (r) => (releasedUnproven(r) ? "released by the owner; whether it moved money is not known" : r.status === "submitted" ? "not known (no signature was recorded)" : r.status === "signed_not_sent" ? "signed and not sent" : "signed, outcome not known"),
};
const DELIVERY_TEXT = {
  awaiting: () => "awaiting an answer",
  delivered: (r) => `delivered (the service answered${Number.isInteger(r.http_status) ? ` HTTP ${r.http_status}` : ""})`,
  failed: (r) => `failed (${Number.isInteger(r.http_status) ? `HTTP ${r.http_status}` : "no usable answer"}${r.body_cut === true ? ", and the answer broke off" : ""}${r.given_up === true ? "; the owner gave it up" : ""})`,
  unknown: (r) => (r.purchase === "giftcard" && r.invoice_id ? `see \`sato-agent giftcard status ${clean(r.invoice_id, 100)}\`` : "not known"),
};

/** The two facts in words, for the row they came from. */
export function x402FactsText(r) {
  const f = x402Facts(r);
  return `payment: ${PAYMENT_TEXT[f.payment](r, f)} · delivery: ${f.delivery === null ? "none due" : DELIVERY_TEXT[f.delivery]?.(r) ?? "not known"}`;
}

// ---------------------------------------------------------------- the same request

/** What makes two requests the same one. The #fragment is never sent, so it does not count. */
function sameThing({ method = "GET", url, body }) {
  if (body !== undefined && body !== null && typeof body !== "string") throw new Error("the body of a paid request must be text");
  const u = new URL(url);
  u.hash = "";
  return JSON.stringify(["x402 request", String(method).toUpperCase(), u.href, body ?? null]);
}

export const requestDigest = (request) => localHmac(sameThing(request));
export const headersDigest = (headers = {}) => localHmac(JSON.stringify(["x402 headers", ...Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))]));
export const paymentDigest = (value) => localHmac(`x402 payment\n${value}`);
/** What the ledger keeps of a request that is about to be paid for. */
export const digestsOf = (request, headers) => ({ request_hmac: requestDigest(request), headers_hmac: headersDigest(headers), key_hmac: localKeyId() });

/** Every x402 payment in the ledger, its lines merged, oldest first. `failed` stays failed whatever came after it. */
export function x402Rows(ledger) {
  const byId = new Map();
  for (const e of ledger.rows) {
    if (typeof e?.id !== "string" || (!byId.has(e.id) && e.kind !== "x402")) continue;
    const prev = byId.get(e.id);
    const next = { ...prev, ...Object.fromEntries(Object.entries(e).filter(([, v]) => v !== null && v !== undefined)), first_ts: prev?.first_ts ?? e.ts };
    byId.set(e.id, prev?.status === "failed" ? { ...next, status: "failed" } : next);
  }
  return [...byId.values()];
}

/** Why this payment stands in the way of another one for the same request: "running", "open", "undelivered", or null. */
function standsInTheWay(r, now) {
  if (r.status === "submitted") return now - Date.parse(r.first_ts) < IN_FLIGHT_MS ? "running" : null;
  if (r.given_up === true) return null;
  if (OPEN.includes(r.status)) return "open";
  // Settled. A gift card is delivered by its own check, and a row without a digest is from a kit that called this finished.
  if (r.status === "confirmed" && r.request_hmac && !r.purchase && deliveryOf(r) !== "delivered") return "undelivered";
  return null;
}

/** The link without its #fragment, or null when it is not one. */
function linkOf(url) {
  try {
    const u = new URL(url);
    u.hash = "";
    return u.href;
  } catch {
    return null;
  }
}

/** What an ask without `--header` pays with: nothing, or the content type the kit adds to a JSON body (src/cli/sign.js). */
const PLAIN_HEADERS = [{}, { "content-type": "application/json" }];

/**
 * Was this row made with the key that is here now? Only then does another digest mean another request. A row with no key id (only
 * unreleased builds wrote a digest without one) is vouched for by anything else on it that this key makes again: the digest of plain
 * headers, or of the signed payment kept for it. Without that nobody can tell, and it is taken for a row of another key.
 */
function madeWithThisKey(r) {
  if (r.key_hmac) return r.key_hmac === localKeyId();
  return PLAIN_HEADERS.some((h) => r.headers_hmac === headersDigest(h)) || keptPayment(r) !== null;
}

/** How a row matches `request`: "same", "unsure" (the same link, and the kit cannot tell more), or null for another request. */
function matcher(request) {
  const digest = requestDigest(request);
  const link = linkOf(request.url);
  return (r, now) => {
    if (r.request_hmac === digest) return "same";
    const sameLink = linkOf(r.url) === link;
    // A row of a kit that wrote no digest: by its link, for a while. Every gift card is paid at one address, so never one of those.
    if (!r.request_hmac) return sameLink && !r.purchase && now - Date.parse(r.first_ts) < OLD_ROW_MS ? "same" : null;
    if (!sameLink || madeWithThisKey(r)) return null;
    // A gift card is told apart by its invoice, which is the whole body of its request.
    if (r.purchase && r.invoice_id) return String(request.body ?? "").includes(JSON.stringify(r.invoice_id)) ? "same" : null;
    return "unsure";
  };
}

/** The payments that match this request ({ row, unsure }): the ones that are surely for it first, and the newest first among each. */
function matches(ledger, request, now) {
  const match = matcher(request);
  const all = x402Rows(ledger).reverse().map((row) => ({ row, how: match(row, now) }));
  return ["same", "unsure"].flatMap((how) => all.filter((m) => m.how === how).map(({ row }) => ({ row, unsure: how === "unsure" })));
}

/** The payment for this same request that is in the way ({ row, why, unsure }), or null. `unsure`: only the link is known to be the same. */
export function earlierPayment(ledger, request, now = Date.now()) {
  for (const m of matches(ledger, request, now)) {
    const why = standsInTheWay(m.row, now);
    if (why) return { ...m, why };
  }
  return null;
}

/** The newest payment for this request ({ row, unsure }) or null, whatever became of it: one that is in the way first. */
export const paymentFor = (ledger, request, now = Date.now()) => earlierPayment(ledger, request, now) ?? matches(ledger, request, now).find((m) => m.row.request_hmac) ?? null;

/** Is there a signed payment here to ask again with? Never for a gift card: its own check (`giftcard status`) speaks about the delivery. */
export const collectable = (row) => !row.purchase && [...OPEN, "confirmed"].includes(row.status) && row.given_up !== true && deliveryOf(row) !== "delivered" && keptPayment(row) !== null;

const refusal = (rule, limit, observed, message) => ({ rule, limit, observed, message });
const SAME = "the same link, method, data and headers";
/** Why nobody can tell, for a row that matches by its link alone. */
const cannotTell = (row) => `the kit cannot tell whether it was for this same request: its local key (local-hmac.key) ${row.key_hmac ? "is not the one from then" : "may not be the one from then"}`;

/**
 * Why `--collect` cannot ask for the answer of this payment, or null. `found` is paymentFor()'s answer. It never invites another
 * payment, except after proof that this one can never move money.
 */
export function collectRefusal(found, { chain, headers = {} } = {}) {
  const row = found?.row;
  const none = (message) => refusal("nothing_to_collect", "a signed payment that waits for its answer", row?.status ?? null, `${message} Nothing was signed or sent now.`);
  if (!row) return none(`the ledger has no payment for this request. --collect needs ${SAME} as the command that paid.`);
  if (found.unsure) return none(`there is a payment at this same link (${paymentText(row)}), but ${cannotTell(row)}. A signed payment is never sent because the link is the same. ${found.why === "open" ? "`sato-agent reconcile` looks up whether the money moved, and the owner can give it up with --give-up." : found.why === "undelivered" ? "Only the owner can give it up, with --give-up." : "`sato-agent history` shows it."}`);
  if (row.purchase) return none(`this payment is a purchase with its own delivery check${row.purchase === "giftcard" && row.invoice_id ? `: \`sato-agent giftcard status ${clean(row.invoice_id, 100)}\`` : ""}.`);
  if (row.status === "submitted") return none(`the ledger shows no signature for this request (${paymentText(row)}).`);
  if (row.status === "signed_not_sent") return none(`this payment was signed and held back on purpose, so it is not sent (${paymentText(row)}).`);
  if (releasedUnproven(row)) return none(`the owner released this payment with \`holds clear\`, and whether it moved money is not known (\`sato-agent reconcile\` looks it up).`);
  if (row.status === "failed") return none(row.reconciled === true ? `this payment never moved money and never can (${paymentText(row)}). Paying for the same request again is a new payment, with the usual checks.` : "nothing was signed for this request.");
  if (row.given_up === true) return none(`the owner gave this payment up (${paymentText(row)}).`);
  if (deliveryOf(row) === "delivered") return none(`the answer to this payment already arrived (${paymentText(row)}), and the kit keeps no copy of it.`);
  if (chain !== undefined && String(chain).toLowerCase() !== row.chain) return none(`this request was paid on ${clean(row.chain, 20)}, not on ${clean(chain, 20)}.`);
  if (!row.headers_hmac) return none(`no signed payment is kept here for this request (${paymentText(row)}): the version of the kit that signed it kept none. \`sato-agent reconcile\` looks up whether the money moved.`);
  if (row.headers_hmac !== headersDigest(headers)) return refusal("request_changed", SAME, "other headers", `the headers are not the ones this request was paid with. Give the same --header values again. Nothing was signed or sent now.`);
  if (!keptPayment(row)) return none(`the signed payment is not kept here any more (it is kept for ${KEEP_DAYS} days at most). \`sato-agent history\` shows what is known about it, and \`sato-agent reconcile\` looks up whether the money moved.`);
  return null;
}

/** A settled payment without its answer, in words: who says that it settled, and what is known about the answer. */
function settledText(row) {
  const f = x402Facts(row);
  const paid = f.payment_basis === "the chain" ? "The chain shows that this payment is settled." : "The service's receipt says that this payment is settled. That is the service's word; the kit has not looked at the chain.";
  const answer = { failed: "The service did not deliver.", awaiting: "No answer has arrived." }[f.delivery] ?? "Nobody knows whether the answer arrived.";
  return `${paid} ${answer} Giving up does not bring the money back.`;
}

/** What giving up the payment for this request needs: `{ row, why, unsure, card, intent }`, or `{ refusal }`. */
export function giveUpPlan(ledger, request, now = Date.now()) {
  const found = earlierPayment(ledger, request, now);
  const no = (message, observed = null) => ({ refusal: refusal("nothing_to_give_up", "a payment that waits for its answer", observed, `${message} Nothing was changed.`) });
  if (!found) return no("no earlier payment stands in the way of this request.");
  const { row, why, unsure } = found;
  if (why === "running") return no(`a run may still be paying ${unsure ? "at this link" : "for this request"} (${paymentText(row)}).`, row.status);
  if (row.purchase) return no("this payment is a purchase with its own delivery check.", row.status);
  if (why === "open" && now - Date.parse(row.first_ts) < OPEN_GIVE_UP_MS) return no(`nobody knows yet whether this payment moved money (${paymentText(row)}). \`sato-agent reconcile\` looks it up. The owner can give it up from 30 minutes after it was signed.`, row.status);
  return {
    row,
    why,
    unsure,
    card: [
      `Give up the answer to a payment: ${paymentText(row)}.`,
      ...(unsure ? [`It was made at this same link, but ${cannotTell(row)}.`] : []),
      why === "open" ? "Nobody knows whether this payment moved money. It keeps counting as before, and `sato-agent reconcile` can still look it up." : settledText(row),
      unsure ? "After this it is no longer in the way of a payment at this link. If that is for the same request, it is a second payment, on top of this one." : "After this the same request can be paid for again. That is a second payment, on top of this one.",
      "The signed payment kept here is deleted. Nothing is signed or sent.",
    ],
    intent: { cmd: "pay --give-up", payment: row.id, chain: row.chain, usd: row.usd, pay_to: row.to },
  };
}

const at = (r) => clean(String(r.first_ts).slice(0, 19).replace("T", " "), 20) + " UTC";
/** "0.01 USDC on Base to 0x…, signed 2026-12-22 10:00:00 UTC" */
export const paymentText = (r) => `${r.usd} USDC on ${isKnownChain(r.chain) ? labelOf(r.chain) : clean(r.chain, 20)} to ${clean(r.to, 60)}, ${r.status === "submitted" ? "started" : "signed"} ${at(r)}`;

/** The ids of every x402 payment so far: what a run knew about when it started. */
export const paymentsKnown = (ledger) => new Set(x402Rows(ledger).map((r) => r.id));

/** The refusal for a payment that matches by its link alone: what is known, what is not, and the ways on. */
function unsureText(row, why) {
  if (why === "running") return `another run is paying at this same link (${paymentText(row)}), and the kit cannot tell whether it is for this same request: that run used another local key (local-hmac.key). Wait for it; \`sato-agent history --since 24h\` shows it.`;
  if (why === "meanwhile") return `another run paid at this same link while this one was getting ready (${paymentText(row)}), and ${cannotTell(row)}. To pay on purpose, run the command again.`;
  const what = why === "open" ? "has no known outcome" : "is settled and has no complete answer";
  const look = why === "open" ? "looks up whether the money moved" : "has nothing left to look up for it";
  return `a payment at this same link ${what} (${paymentText(row)}), and ${cannotTell(row)}. \`sato-agent reconcile\` ${look}. Only the owner can give it up, with --give-up; then this link can be paid again.`;
}

/**
 * The refusal of a second payment for the same request, [] when none is in the way. Each message stays under the 500 characters Refused
 * prints. `known` (paymentsKnown, taken when this run started) also refuses a payment that another run began AND finished since: two
 * runs at once buy one thing, while a run that starts after a finished one buys it again.
 */
export function duplicateRefusals(ledger, request, now = Date.now(), known = null) {
  let found = earlierPayment(ledger, request, now);
  if (!found && known) {
    const m = matches(ledger, request, now).find(({ row: r }) => r.request_hmac && r.status === "confirmed" && r.given_up !== true && !known.has(r.id));
    if (m) found = { ...m, why: "meanwhile" };
  }
  if (!found) return [];
  const { row, why, unsure } = found;
  const f = x402Facts(row);
  const canCollect = !unsure && !["running", "meanwhile"].includes(why) && collectable(row);
  const ask = canCollect ? ` ${COLLECT_HINT}` : "";
  const old = why === "open" && now - Date.parse(row.first_ts) >= OPEN_GIVE_UP_MS ? " If that cannot tell, the owner can give it up with --give-up." : "";
  const says = unsure
    ? unsureText(row, why)
    : why === "running"
      ? `another run is paying for this same request (${paymentText(row)}). Wait for it; \`sato-agent history --since 24h\` shows it.`
      : why === "meanwhile"
        ? `another run paid for this same request while this one was getting ready (${paymentText(row)}). To buy it a second time on purpose, run the command again.`
      : row.purchase === "giftcard"
        ? `this same request already has a payment whose outcome is not known (${paymentText(row)}). \`sato-agent giftcard status ${clean(row.invoice_id, 100)}\` shows the delivery.`
        : why === "open"
          ? `this same request already has a payment whose outcome is not known (${paymentText(row)}).${ask} \`sato-agent reconcile\` looks up whether the money moved.${old}`
          : `this same request is already paid for${f.delivery === "unknown" ? ", and nobody knows whether the answer arrived" : " and not delivered"} (${paymentText(row)}).${ask} Only the owner can give it up, with --give-up; after that it can be paid for again.`;
  return [
    {
      rule: DUPLICATE_RULE,
      limit: "one payment for one request",
      observed: row.status,
      message: `${says} Nothing was signed now.`,
      // same_request: null when only the link is known to be the same.
      earlier: { id: row.id, same_request: unsure ? null : true, first_ts: row.first_ts, status: row.status, chain: row.chain ?? null, usd: row.usd ?? null, pay_to: row.to ?? null, payment: f.payment, payment_basis: f.payment_basis, delivery: f.delivery, collect: canCollect },
    },
  ];
}

// ---------------------------------------------------------------- the signed payment, kept until it is answered

const folder = () => join(home(), "x402-unfinished");
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const fileOf = (id) => (ID.test(String(id)) ? join(folder(), `${id}.json`) : null);
const HEADER_NAMES = ["PAYMENT-SIGNATURE", "X-PAYMENT"];

/** Make the folder. Called before anything is signed, so that a disk that cannot take the file stops the payment while it costs nothing. */
export function readyToKeep() {
  ensureHome();
  fs.mkdirSync(folder(), { recursive: true, mode: 0o700 });
  fs.chmodSync(folder(), 0o700);
  fs.accessSync(folder(), fs.constants.W_OK);
}

/** Keep the signed payment of one ledger row. Throws when it cannot be written. */
export function keepSigned(id, { header, value }) {
  const file = fileOf(id);
  if (!file || !HEADER_NAMES.includes(header) || typeof value !== "string" || !value) throw new Error("the signed payment is not in a form this kit can keep");
  readyToKeep();
  writePrivate(file, `${JSON.stringify({ v: 1, id, header, value })}\n`, { atomic: true });
}

function storedFile(id) {
  const file = fileOf(id);
  return file && fs.existsSync(file) ? file : null;
}

/** The kept payment of a row, only when it is the very one the ledger recorded; null when there is none. */
export function keptPayment(row) {
  const file = storedFile(row.id);
  if (!file) return null;
  try {
    if (localKeyId() === null) return null; // the key is gone, so nothing shows that this is the one
    const o =JSON.parse(fs.readFileSync(file, "utf8"));
    if (o?.v !== 1 || o.id !== row.id || !HEADER_NAMES.includes(o.header) || typeof o.value !== "string") return null;
    return paymentDigest(o.value) === row.payment_hmac ? { header: o.header, value: o.value } : null;
  } catch {
    return null; // never quoted: it holds a signed payment
  }
}

/** Delete it. Never throws: the next tidyKept tries again. */
export function dropKept(id) {
  const file = fileOf(id);
  if (!file) return;
  try {
    fs.rmSync(file, { force: true });
  } catch {
    /* tidyKept */
  }
}

/** Delete every kept payment that has no use any more. Never throws. */
export function tidyKept(ledger, now = Date.now()) {
  let names;
  try {
    names = fs.readdirSync(folder());
  } catch {
    return; // no folder: nothing was ever kept
  }
  const rows = new Map(x402Rows(ledger).map((r) => [r.id, r]));
  for (const name of names) {
    const path = join(folder(), name);
    try {
      const row = rows.get(name.replace(/\.json(\..*)?$/, ""));
      const old = now - fs.statSync(path).mtimeMs > KEEP_MS;
      // Written just before its ledger line: a file with no use yet by the ledger's word may belong to a run at work.
      // One released by `holds clear` is kept: if it turns out to have settled, `--collect` needs it for the answer.
      const done = row && !releasedUnproven(row) && (row.given_up === true || ["failed", "signed_not_sent"].includes(row.status) || deliveryOf(row) === "delivered");
      if (old || done) fs.rmSync(path, { force: true });
    } catch {
      /* gone already, or not ours to delete */
    }
  }
}
