// Test only: preloaded into a spawned CLI after record-run.mjs. A small fake of the chains and of Hyperliquid's info endpoint for
// `overview`. Every request is written to SATO_TEST_REQUESTS as "<host> <method>"; a method this fake does not know fails the request,
// so a run that sent or signed anything would show it. SATO_TEST_OVERVIEW is JSON: { down, unknownDecimals }.
import { appendFileSync } from "node:fs";

const world = JSON.parse(process.env.SATO_TEST_OVERVIEW || "{}");
const LOG = process.env.SATO_TEST_REQUESTS;
const note = (line) => appendFileSync(LOG, `${line}\n`);

const word = (n) => BigInt(n).toString(16).padStart(64, "0");
const now = () => Math.floor(Date.now() / 1000);

/** What each token holds, by contract (lower case) or mint. */
const HELD = {
  "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913": 25_500_000n, // USDC on Base
  "0x1111111111111111111111111111111111111111": 5_000_000_000_000_000_000n, // a bought token with no feed
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: 7_250_000n,
};

function ethCall({ to, data }) {
  const token = to.toLowerCase();
  const selector = data.slice(0, 10);
  if (selector === "0x70a08231") return `0x${word(HELD[token] ?? 0n)}`; // balanceOf
  if (selector === "0x313ce567") return `0x${word(token === "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" ? 6 : token.startsWith("0x1111") ? 18 : 8)}`; // decimals
  if (selector === "0xdd62ed3e") return `0x${word(1_000_000)}`; // allowance
  if (selector === "0xfeaf968c") {
    // latestRoundData: the sequencer feed answers 0 (up) since long ago, a price feed 2000 USD
    const sequencer = token === "0xbcf85224fc0756b9fa45aa7892530b47e10b6433";
    return `0x${[1, sequencer ? 0 : 2000_00000000n, now() - 100_000, now() - 10, 1].map(word).join("")}`;
  }
  throw new Error(`unknown call ${selector}`);
}

function evm(method, params) {
  if (method === "eth_chainId") return "0x2105";
  if (method === "eth_getBalance") return "0x" + (10n ** 16n).toString(16);
  if (method === "eth_call") return ethCall(params[0]);
  throw new Error(`method not faked: ${method}`);
}

function solana(method, params) {
  const context = { slot: 1 };
  if (method === "getBalance") return { context, value: 2_000_000_000 };
  if (method === "getTokenAccountsByOwner") {
    const units = HELD[params[1].mint];
    const value = units === undefined ? [] : [{ pubkey: "So11111111111111111111111111111111111111112", account: { data: { parsed: { info: { tokenAmount: { amount: String(units), decimals: 6 } } } }, executable: false, lamports: 1, owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", rentEpoch: 0, space: 165 } }];
    return { context, value };
  }
  throw new Error(`method not faked: ${method}`);
}

function hyperliquid(body) {
  if (body.type === "clearinghouseState") {
    return {
      marginSummary: { accountValue: "150.5", totalNtlPos: "60", totalMarginUsed: "20" },
      withdrawable: "130",
      assetPositions: [{ position: { coin: "BTC", szi: "0.001", entryPx: "60000", positionValue: "60", leverage: { value: 3, type: "isolated" }, liquidationPx: "41000", marginUsed: "20" } }],
    };
  }
  if (body.type === "openOrders") return [{ coin: "BTC", side: "B", sz: "0.002", limitPx: "55000", oid: 77, cloid: null }];
  throw new Error(`info type not faked: ${body.type}`);
}

const reply = (value) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : (input.url ?? input.href));
  const body = JSON.parse(init?.body ?? (await input.text()));
  const host = url.host;
  const many = Array.isArray(body) ? body : [body];
  for (const call of many) note(`${host}${url.pathname === "/" ? "" : url.pathname} ${call.method ?? call.type}`);
  if ((world.down ?? []).some((d) => host.includes(d))) throw new TypeError("fetch failed");
  if (host.includes("hyperliquid")) {
    if (url.pathname !== "/info") throw new Error(`not faked: ${url.pathname}`);
    return reply(hyperliquid(body));
  }
  const answer = ({ id, method, params }) => ({ jsonrpc: "2.0", id, result: host.includes("solana") ? solana(method, params) : evm(method, params) });
  return reply(Array.isArray(body) ? body.map(answer) : answer(body));
};
