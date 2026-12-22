// The seller's HTTP server. The order is fixed: check the payment's terms here, take it in hand so it is used once, VERIFY with the
// facilitator, do the work, and only when there is a result to deliver SETTLE. The result leaves this computer only after the
// facilitator says the payment settled. Nothing here signs, holds a key or spends.

import { createServer } from "node:http";
import { clean } from "../text.js";
import { settle, verify } from "./facilitator.js";
import * as ledger from "./ledger.js";
import { createLimiter } from "./limit.js";
import { encodeHeader, paymentRequired } from "./offer.js";
import { MIN_LEFT_S, readPayment } from "./payment.js";

const MAX_BODY_BYTES = 1_000_000;
/** Sales worked on at one time: each can be a process. */
const MAX_IN_FLIGHT = 4;
/** The kit's own buyer waits 60 s for an answer, checking and settling included. A Solana blockhash lives about a minute. */
const WORK_TIMEOUT_MS = { evm: 45_000, solana: 25_000 };

function send(res, status, body, headers = {}) {
  if (res.destroyed || res.headersSent) return;
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers, "content-length": buffer.length });
  res.end(buffer);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * `offer`: { chain, requirements, name, description, publicUrl, discoverable }. `work`: src/sell/work.js. `maxPerDay`: a number or
 * null. `maxUnpaidPerMinute`: the limit of src/sell/limit.js. `facilitatorKey`: sent to the facilitator only. `log(line)`: what
 * the seller is told as it happens.
 */
export function createSellServer({ offer, work, facilitator, facilitatorKey: key = null, maxPerDay = null, maxUnpaidPerMinute, log = () => {}, fetchImpl, now = Date.now }) {
  const { requirements, name, description, publicUrl, discoverable } = offer;
  const evm = requirements.network.startsWith("eip155:");
  let inFlight = 0;
  const pending = new Set(); // payments being verified: each can be in hand once
  const limit = { perMinute: maxUnpaidPerMinute, now };
  const unpaidRequests = createLimiter(limit);
  const refusedPayments = createLimiter(limit);
  let refusedAt = now();
  let refusedPayers = new Set(); // who already has a `refused` line this minute

  function noteRefused(payer, reason) {
    if (now() - refusedAt >= 60_000) {
      refusedAt = now();
      refusedPayers = new Set();
    }
    const who = (payer ?? "unknown").toLowerCase();
    if (refusedPayers.has(who)) return;
    refusedPayers.add(who);
    ledger.refused(payer, offer.chain, reason);
  }

  const slowDown = (res, limiter) => send(res, 429, { error: "too many requests with no payment that goes through; nothing was charged. Try again shortly" }, { "retry-after": String(limiter.retryAfter()) });

  const resourceUrl = (req) => {
    if (publicUrl) return publicUrl;
    const host = /^[A-Za-z0-9.\-:[\]]{1,255}$/.test(req.headers.host ?? "") ? req.headers.host : "127.0.0.1";
    return `http://${host}${req.url.startsWith("/") ? req.url : "/"}`;
  };

  /** 402 with the offer, so a buyer can start again. `error`: why, in words. */
  function refuse(req, res, error, headers = {}) {
    const required = paymentRequired({
      requirements,
      url: resourceUrl(req),
      name,
      description,
      mimeType: work.mimeType,
      discover: discoverable ? { method: work.method, outputType: work.outputType } : null,
      ...(error ? { error } : {}),
    });
    send(res, 402, required, { "payment-required": encodeHeader(required), ...headers });
  }

  const full = (res) => send(res, 429, { error: "this seller has reached its sales for the last 24 hours; nothing was charged" }, { "retry-after": "3600" });

  async function sale(req, res, header) {
    const from = req.socket.remoteAddress ?? "unknown";
    // Counted before anything is asked, and taken back only when the payment verifies: a flood cannot outrun the count.
    const takeBack = refusedPayments.take(from);
    if (!takeBack) return slowDown(res, refusedPayments);
    const read = readPayment(header, requirements);
    if (!read.ok) return read.status === 402 ? refuse(req, res, read.reason) : send(res, 400, { error: read.reason });
    const body = await readBody(req);
    if (body === null) return send(res, 413, { error: "the request body is too large; nothing was charged" });
    if (inFlight >= MAX_IN_FLIGHT) {
      takeBack();
      return send(res, 503, { error: "busy; nothing was charged" }, { "retry-after": "5" });
    }
    inFlight += 1;
    try {
      await settleSale(req, res, read, body, takeBack);
    } finally {
      inFlight -= 1;
    }
  }

  /** The answer for a payment the ledger will not take. */
  const notTaken = (req, res, why) => {
    if (why === "replay") return refuse(req, res, "this payment was already used; sign a new one");
    if (why === "day_limit") return full(res);
    return send(res, 503, { error: "the seller's ledger cannot be read; nothing was charged" });
  };

  /** Verify with the facilitator, then take the payment in hand: the sale's id, or null once the buyer has been answered. */
  async function admit(req, res, read, takeBack) {
    if (pending.has(read.key)) return void refuse(req, res, "this payment was already used; sign a new one");
    const why = ledger.refusalFor(read.key, maxPerDay); // a used payment costs the facilitator nothing
    if (why) return void notTaken(req, res, why);
    pending.add(read.key);
    try {
      let checked;
      try {
        checked = await verify(facilitator, read.payload, requirements, { fetchImpl, key });
      } catch {
        noteRefused(read.payer, "no verdict from the facilitator");
        log("A payment could not be verified: the facilitator gave no verdict. Nothing was done.");
        return void send(res, 503, { error: "the payment could not be verified; nothing was done or charged" }, { "retry-after": "30" });
      }
      if (!checked.valid) {
        noteRefused(read.payer, checked.reason);
        return void refuse(req, res, checked.reason);
      }
      takeBack();
      const payer = checked.payer ?? read.payer;
      const held = await ledger.reserve({ key: read.key, chain: offer.chain, network: requirements.network, amount: requirements.amount, payer, payTo: requirements.payTo, token: requirements.asset, proof: read.proof, maxPerDay });
      if (!held.ok) return void notTaken(req, res, held.why);
      ledger.record(held.id, "verified", { payer });
      return { id: held.id, payer };
    } finally {
      pending.delete(read.key);
    }
  }

  async function settleSale(req, res, read, body, takeBack) {
    const chain = offer.chain;
    const taken = await admit(req, res, read, takeBack);
    if (!taken) return;
    const { id, payer } = taken;

    // The work has to end while the payment can still be settled.
    const limit = WORK_TIMEOUT_MS[evm ? "evm" : "solana"];
    const timeoutMs = read.secondsLeft === null ? limit : Math.min(limit, (read.secondsLeft - MIN_LEFT_S / 2) * 1000);
    let result;
    try {
      result = await work.run({ body, method: req.method, query: new URL(req.url, "http://seller").search, contentType: req.headers["content-type"], timeoutMs });
    } catch {
      result = { ok: false, reason: "the work failed" };
    }
    const unpaid = (status, error, reason) => {
      ledger.record(id, "refunded-n/a", { reason });
      log(`A sale was not settled: ${reason}.`);
      return send(res, status, { paid: false, error });
    };
    if (!result.ok) return unpaid(502, "the work failed; the payment was not settled and nothing was charged", result.reason);
    if (res.destroyed || req.socket.destroyed) return unpaid(499, "the buyer left", "the buyer left before the result was ready");
    ledger.record(id, "delivered");

    const done = await settle(facilitator, read.payload, requirements, { fetchImpl, key });
    const answer = (success) => ({
      "payment-response": encodeHeader({ success, ...(success ? {} : { errorReason: done.reason }), transaction: done.tx ?? "", network: requirements.network, payer: payer ?? "" }),
    });
    if (done.outcome === "settled") {
      try {
        ledger.record(id, "settled", { tx: done.tx });
      } catch {
        log(`A sale settled (transaction ${clean(done.tx, 100)}) and could not be written to the seller's ledger.`);
      }
      log(`Sold: ${requirements.amount} USDC base units on ${chain}, transaction ${clean(done.tx, 100)}.`);
      return send(res, 200, result.body, { "content-type": result.type, ...answer(true) });
    }
    const unknown = done.outcome === "unknown";
    ledger.record(id, "settle_failed", { reason: done.reason, ...(done.tx ? { tx: done.tx } : {}), ...(unknown ? { outcome_unknown: true } : {}) });
    log(unknown ? `A settlement's outcome is unknown (${done.reason}). The money may still have moved. Look on the chain with: sato-agent sell resolve ${id}` : `A settlement failed: ${done.reason}.`);
    // The result is withheld. An unknown outcome is not said to be unpaid.
    if (unknown) return send(res, 503, { paid: null, settlement: "unknown", error: "the settlement's outcome is unknown and the result is withheld. The payment may still go through: check before paying again" }, answer(false));
    return send(res, 402, { paid: false, error: "the facilitator reports that the settlement failed, so the result is withheld" }, answer(false));
  }

  const server = createServer({ maxHeaderSize: 64 * 1024 }, (req, res) => {
    res.on("error", () => {});
    Promise.resolve()
      .then(() => {
        if (req.method !== "GET" && req.method !== "POST") return send(res, 405, { error: "GET or POST" }, { allow: "GET, POST" });
        if (ledger.dayLimitReached(maxPerDay)) return full(res);
        const header = req.headers["payment-signature"];
        if (header === undefined) return unpaidRequests.take(req.socket.remoteAddress ?? "unknown") ? refuse(req, res) : slowDown(res, unpaidRequests);
        return sale(req, res, String(header));
      })
      .catch((err) => {
        log(`A request failed inside the seller: ${clean(err?.message, 200)}`);
        send(res, 500, { error: "the seller could not finish this request" });
      })
      .finally(() => req.resume());
  });
  return server;
}
