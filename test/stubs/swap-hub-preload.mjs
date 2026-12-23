// Test only, for a spawned CLI (test/outside-world.js): the throwaway Sato Hub key is added to the pinned set, its JWKS is
// served from SATO_TEST_HUB, Jupiter is answered by the test's own local server, x402.test is a seller that asks for a payment
// and takes it, and nothing else outside 127.0.0.1 is reached.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { register } from "node:module";
import { encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { bitrefillWorld } from "../bitrefill-world.js";

register("./pin-test-key-hooks.mjs", import.meta.url);

const bitrefill = bitrefillWorld();

const real = globalThis.fetch;
const world = JSON.parse(process.env.SATO_TEST_HUB || "{}");

const OFFERS = {
  "/evm": { network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x4444444444444444444444444444444444444444", extra: { name: "USD Coin", version: "2" } },
  "/sol": { network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", payTo: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", extra: { feePayer: "2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4" } },
};

/** SATO_TEST_SELLER_LOG: one line per request to the seller. SATO_TEST_SELLER_HOLD: a paid answer waits while that file is there. */
async function seller(url, headers, method) {
  const path = new URL(url).pathname;
  // SATO_TEST_SELLER_TERMS: a file whose fields (amount, payTo) replace the offer's, so a test can change what the seller asks.
  const terms = process.env.SATO_TEST_SELLER_TERMS;
  const offer = OFFERS[path] && { ...OFFERS[path], ...(terms && existsSync(terms) ? JSON.parse(readFileSync(terms, "utf8")) : {}) };
  if (!offer) return new Response("no", { status: 404 });
  if (offer.free) return new Response("free goods", { status: 200, headers: { "content-type": "text/plain" } }); // no longer asks for payment
  const unpaid = !headers.has("payment-signature") && !headers.has("x-payment");
  if (process.env.SATO_TEST_SELLER_LOG) appendFileSync(process.env.SATO_TEST_SELLER_LOG, `${unpaid ? "unpaid" : "paid"} ${method} ${path}\n`);
  if (!unpaid && process.env.SATO_TEST_SELLER_HOLD) while (existsSync(process.env.SATO_TEST_SELLER_HOLD)) await new Promise((r) => setTimeout(r, 50));
  if (unpaid) {
    const required = { x402Version: 2, resource: { url }, accepts: [{ scheme: "exact", amount: "500000", maxTimeoutSeconds: 60, ...offer }] };
    return new Response("{}", { status: 402, headers: { "payment-required": encodePaymentRequiredHeader(required) } });
  }
  const paid = { success: true, transaction: path === "/evm" ? `0x${"ab".repeat(32)}` : "5".repeat(88), network: offer.network };
  return new Response("goods", { status: 200, headers: { "content-type": "text/plain", "payment-response": encodePaymentResponseHeader(paid) } });
}

globalThis.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith("http://127.0.0.1:")) return real(input, init);
  if (url === "https://satohub.ai/.well-known/jwks.json") return Response.json(world.jwks ?? { keys: [] });
  if (url.startsWith("https://api.jup.ag/swap/v1/")) return real(`${world.base}/jup/${url.slice("https://api.jup.ag/swap/v1/".length)}`, init);
  // The seller's facilitator: what it supports, for `sell offer` on Solana.
  if (url === "https://x402.test/facilitator/supported") {
    const kinds = [{ x402Version: 2, scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", extra: { feePayer: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" } }];
    return new Response(JSON.stringify({ kinds }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (url.startsWith("https://x402.test/")) return seller(url, input instanceof Request ? input.headers : new Headers(init?.headers), input instanceof Request ? input.method : (init?.method ?? "GET"));
  if (url.startsWith("https://api.bitrefill.com/")) return bitrefill.fetch(input, init);
  throw new TypeError(`no network in this test: ${new URL(url).host}`);
};
